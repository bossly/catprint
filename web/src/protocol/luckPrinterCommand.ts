/**
 * Protocol encoder for LuckPrinter / AiYin / Fichero / Crafts&Co BLE thermal printers
 * (e.g., "FICHERO CRAFTS&CO|4777") communicating over GATT Service 0xFF00 / Write 0xFF02.
 *
 * Uses ESC/POS `GS v 0` (1D 76 30) raster bitmaps (MSB-first) wrapped in vendor `10 FF`
 * control commands (Lujiang `F1 03`/`F1 45` or AiYin `FE 01`/`FE 45`).
 */

export type LuckPrinterVariant = 'lujiang' | 'aiyin';

/** Thermal density level: 0 = light, 1 = medium/normal, 2 = dark/thick */
export type LuckPrinterDensity = 0 | 1 | 2;

/** Paper type: 0 = gap/label, 1 = black mark, 2 = continuous */
export type LuckPrinterPaperType = 0 | 1 | 2;

export interface LuckPrintJob {
  readonly initPackets: ReadonlyArray<Uint8Array>;
  readonly rasterChunks: ReadonlyArray<Uint8Array>;
  readonly finishPackets: ReadonlyArray<Uint8Array>;
}

export interface LuckPrintJobOptions {
  readonly lines: ReadonlyArray<Uint8Array>;
  readonly variant?: LuckPrinterVariant;
  readonly density?: LuckPrinterDensity;
  readonly bytesPerLine?: number;
  readonly chunkSize?: number;
  readonly feedAfterPrint?: boolean;
  readonly feedDots?: number;
}

/** Precomputed 256-entry lookup table to reverse bit order within a byte (LSB-first <-> MSB-first). */
export const BIT_REVERSE_TABLE: ReadonlyArray<number> = Array.from({ length: 256 }, (_, value) => {
  let b = value;
  b = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4);
  b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2);
  b = ((b & 0xaa) >> 1) | ((b & 0x55) << 1);
  return b;
});

/**
 * Reverses the bit order of a single byte (pixel 0 at bit 0 -> pixel 0 at bit 7).
 */
export function reverseByteBits(byte: number): number {
  return BIT_REVERSE_TABLE[byte & 0xff];
}

/**
 * Converts CatPrint's LSB-first thermal lines (default 48 bytes / 384 dots each)
 * into a contiguous MSB-first raster buffer expected by ESC/POS `GS v 0`.
 */
export function lsbLinesToMsbRaster(
  lines: ReadonlyArray<Uint8Array>,
  bytesPerLine: number = 48
): Uint8Array {
  const raster = new Uint8Array(lines.length * bytesPerLine);
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row];
    if (line.length !== bytesPerLine) {
      throw new Error(
        `Thermal print line must be exactly ${bytesPerLine} bytes (${bytesPerLine * 8} dots), got ${line.length}`
      );
    }
    const rowOffset = row * bytesPerLine;
    for (let i = 0; i < bytesPerLine; i++) {
      raster[rowOffset + i] = BIT_REVERSE_TABLE[line[i] & 0xff];
    }
  }
  return raster;
}

/**
 * Splits a byte buffer into BLE MTU-safe chunks.
 */
export function chunkBytes(data: Uint8Array, chunkSize: number = 100): Uint8Array[] {
  const safeSize = Math.max(1, Math.floor(chunkSize));
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.length; offset += safeSize) {
    chunks.push(data.slice(offset, Math.min(offset + safeSize, data.length)));
  }
  return chunks;
}

/**
 * Command factory for LuckPrinter / AiYin / Fichero thermal printers.
 */
export const LuckPrinterCommand = {
  /** 12 null bytes to wake the printer from BLE sleep */
  wakeUp(): Uint8Array {
    return new Uint8Array(12);
  },

  /** `10 FF 10 00 nn` — Set thermal print density (0 = light, 1 = medium, 2 = dark) */
  setDensity(density: LuckPrinterDensity = 1): Uint8Array {
    return new Uint8Array([0x10, 0xff, 0x10, 0x00, density]);
  },

  /** `10 FF 84 nn` — Set paper media type (0 = gap/label, 1 = black mark, 2 = continuous) */
  setPaperType(paperType: LuckPrinterPaperType = 2): Uint8Array {
    return new Uint8Array([0x10, 0xff, 0x84, paperType]);
  },

  /** Maps CatPrint's 16-bit energyLevel slider (0x2000–0xFFFF) to LuckPrinter density (0 | 1 | 2) */
  energyLevelToDensity(energyLevel: number): LuckPrinterDensity {
    if (energyLevel < 0x5555) {
      return 0;
    }
    if (energyLevel < 0xaaaa) {
      return 1;
    }
    return 2;
  },

  /** Query device status (`10 FF 40`) */
  getDeviceStatus(): Uint8Array {
    return new Uint8Array([0x10, 0xff, 0x40]);
  },

  /** Enable printer session (Lujiang: `10 FF F1 03`, AiYin: `10 FF FE 01`) */
  enablePrinter(variant: LuckPrinterVariant = 'lujiang'): Uint8Array {
    if (variant === 'aiyin') {
      return new Uint8Array([0x10, 0xff, 0xfe, 0x01]);
    }
    return new Uint8Array([0x10, 0xff, 0xf1, 0x03]);
  },

  /** Stop/finalize print session (Lujiang: `10 FF F1 45`, AiYin: `10 FF FE 45`) */
  stopPrinter(variant: LuckPrinterVariant = 'lujiang'): Uint8Array {
    if (variant === 'aiyin') {
      return new Uint8Array([0x10, 0xff, 0xfe, 0x45]);
    }
    return new Uint8Array([0x10, 0xff, 0xf1, 0x45]);
  },

  /**
   * ESC/POS `GS v 0` raster bit-image header:
   * `[0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH]`
   */
  rasterImageHeader(bytesPerLine: number, lineCount: number): Uint8Array {
    const x = Math.max(0, Math.min(0xffff, Math.round(bytesPerLine)));
    const y = Math.max(0, Math.min(0xffff, Math.round(lineCount)));
    return new Uint8Array([
      0x1d,
      0x76,
      0x30,
      0x00,
      x & 0xff,
      (x >> 8) & 0xff,
      y & 0xff,
      (y >> 8) & 0xff,
    ]);
  },

  /**
   * ESC/POS `ESC J n` (`1B 4A n`) feed paper forward by `dots` (0..N, split into <= 255 dot steps).
   */
  feedDots(dots: number): Uint8Array[] {
    let remaining = Math.max(0, Math.round(dots));
    const packets: Uint8Array[] = [];
    while (remaining > 0) {
      const step = Math.min(255, remaining);
      packets.push(new Uint8Array([0x1b, 0x4a, step]));
      remaining -= step;
    }
    return packets;
  },

  /** ESC/POS `GS FF` (`1D 0C`) form feed / advance to next label gap */
  formFeed(): Uint8Array {
    return new Uint8Array([0x1d, 0x0c]);
  },

  /**
   * Builds a complete LuckPrinter / Fichero print job from LSB-first thermal lines.
   */
  buildPrintJob(options: LuckPrintJobOptions): LuckPrintJob {
    const {
      lines,
      variant = 'lujiang',
      density = 1,
      bytesPerLine = 48,
      chunkSize = 100,
      feedAfterPrint = true,
      feedDots = 80,
    } = options;

    const initPackets: Uint8Array[] = [
      LuckPrinterCommand.wakeUp(),
      LuckPrinterCommand.setDensity(density),
      LuckPrinterCommand.enablePrinter(variant),
    ];

    let rasterChunks: Uint8Array[] = [];
    if (lines.length > 0) {
      const header = LuckPrinterCommand.rasterImageHeader(bytesPerLine, lines.length);
      const rasterData = lsbLinesToMsbRaster(lines, bytesPerLine);
      const combined = new Uint8Array(header.length + rasterData.length);
      combined.set(header, 0);
      combined.set(rasterData, header.length);
      rasterChunks = chunkBytes(combined, chunkSize);
    }

    const finishPackets: Uint8Array[] = [];
    if (feedAfterPrint && feedDots > 0) {
      finishPackets.push(...LuckPrinterCommand.feedDots(feedDots));
    }
    finishPackets.push(LuckPrinterCommand.stopPrinter(variant));

    return {
      initPackets,
      rasterChunks,
      finishPackets,
    };
  },
};
