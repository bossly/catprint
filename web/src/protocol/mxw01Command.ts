import { calculateCRC8 } from './crc8.ts';
import { chunkBytes } from './luckPrinterCommand.ts';

/**
 * Protocol encoder for MXW01 BLE thermal printers communicating over
 * GATT Service 0xAE30 (Control Write 0xAE01, Notify 0xAE02, Data Write 0xAE03).
 *
 * Control Packet Format (`0xAE01`):
 * - Magic Header: [0x22, 0x21]
 * - Command ID: UInt8
 * - Separator: 0x00
 * - Payload Length: UInt16 Little-Endian [len & 0xFF, (len >> 8) & 0xFF]
 * - Payload: Uint8Array
 * - Checksum: CRC-8 (poly 0x07, init 0x00) over the payload
 * - Terminator: 0xFF
 *
 * Raster Data (`0xAE03`):
 * - Raw 1-bpp LSB-first rows (48 bytes / 384 dots per row, `0x01` = leftmost pixel),
 *   padded to at least `MXW01_MIN_ROWS` (90) rows.
 */

export const MXW01_MIN_ROWS = 90;
export const MXW01_BYTES_PER_LINE = 48;
export const MXW01_DEFAULT_INTENSITY = 0x5d; // 93

export const Mxw01CommandId = {
  GET_STATUS: 0xa1,
  SET_INTENSITY: 0xa2,
  PRINT: 0xa9,
  PRINT_COMPLETE: 0xaa,
  FLUSH: 0xad,
} as const;

export interface Mxw01PrintJob {
  readonly totalRows: number;
  readonly intensity: number;
  readonly initPackets: ReadonlyArray<Uint8Array>;
  readonly printRequestPacket: Uint8Array;
  readonly rasterChunks: ReadonlyArray<Uint8Array>;
  readonly flushPacket: Uint8Array;
}

export interface Mxw01PrintJobOptions {
  readonly lines: ReadonlyArray<Uint8Array>;
  readonly intensity?: number;
  readonly bytesPerLine?: number;
  readonly chunkSize?: number;
  readonly feedAfterPrint?: boolean;
  readonly feedRows?: number;
  readonly minRows?: number;
}

/**
 * Represents a framed control packet (`0x22 0x21`) for MXW01 thermal printers.
 */
export class Mxw01Packet {
  public static readonly HEADER = [0x22, 0x21] as const;
  public static readonly FOOTER = 0xff;

  public readonly command: number;
  public readonly payload: Uint8Array;
  public readonly crc: number;

  constructor(command: number, payload: Uint8Array | ReadonlyArray<number> = new Uint8Array(0)) {
    this.command = command & 0xff;
    this.payload = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    this.crc = calculateCRC8(this.payload);
  }

  /** Serializes the packet into binary data ready for `0xAE01`. */
  public serialize(): Uint8Array {
    const length = this.payload.length;
    const buffer = new Uint8Array(8 + length);

    buffer[0] = Mxw01Packet.HEADER[0];
    buffer[1] = Mxw01Packet.HEADER[1];
    buffer[2] = this.command;
    buffer[3] = 0x00;
    buffer[4] = length & 0xff;
    buffer[5] = (length >> 8) & 0xff;
    buffer.set(this.payload, 6);
    buffer[6 + length] = this.crc;
    buffer[7 + length] = Mxw01Packet.FOOTER;

    return buffer;
  }
}

/**
 * High-level command factory for MXW01 thermal printers.
 */
export const Mxw01Command = {
  /** `0xA1`: Query printer status */
  getStatus(): Mxw01Packet {
    return new Mxw01Packet(Mxw01CommandId.GET_STATUS, [0x00]);
  },

  /** `0xA2`: Set print head intensity/density (`0..255`, default `0x5D`) */
  setIntensity(intensity: number = MXW01_DEFAULT_INTENSITY): Mxw01Packet {
    const clamped = Math.max(0, Math.min(255, Math.round(intensity)));
    return new Mxw01Packet(Mxw01CommandId.SET_INTENSITY, [clamped]);
  },

  /**
   * Maps CatPrint's 16-bit `energyLevel` slider (`0x2000..0xFFFF`) to a safe
   * MXW01 thermal intensity (`60..145`, with default `0x7000` -> `90`, near `0x5D`).
   */
  energyLevelToIntensity(energyLevel: number): number {
    const minEnergy = 0x2000;
    const maxEnergy = 0xffff;
    const clamped = Math.max(minEnergy, Math.min(maxEnergy, energyLevel));
    const ratio = (clamped - minEnergy) / (maxEnergy - minEnergy);
    return Math.round(60 + ratio * 85); // 60..145
  },

  /** `0xA9`: Initiate raster print job for `totalRows` (1-bpp mode `0x30`) */
  printRequest(totalRows: number, mode: number = 0x30): Mxw01Packet {
    const rows = Math.max(0, Math.min(0xffff, Math.round(totalRows)));
    return new Mxw01Packet(Mxw01CommandId.PRINT, [
      rows & 0xff,
      (rows >> 8) & 0xff,
      mode & 0xff,
      0x00,
    ]);
  },

  /** `0xAD`: Flush/complete print job */
  flushPrint(): Mxw01Packet {
    return new Mxw01Packet(Mxw01CommandId.FLUSH, [0x00]);
  },

  /**
   * Builds a complete MXW01 print job:
   * - appends optional trailing blank rows for paper feed,
   * - pads to at least `minRows` (90) blank rows,
   * - packs LSB-first lines into contiguous raster chunks for `0xAE03`.
   */
  buildPrintJob(options: Mxw01PrintJobOptions): Mxw01PrintJob {
    const bytesPerLine = options.bytesPerLine ?? MXW01_BYTES_PER_LINE;
    const chunkSize = options.chunkSize ?? bytesPerLine * 5; // 240 bytes (5 rows) per BLE write
    const intensity = options.intensity ?? MXW01_DEFAULT_INTENSITY;
    const minRows = options.minRows ?? MXW01_MIN_ROWS;
    const extraFeedRows =
      options.feedAfterPrint && (options.feedRows ?? 0) > 0 ? Math.round(options.feedRows!) : 0;

    const paddedLines: Uint8Array[] = [...options.lines];
    const blankLine = new Uint8Array(bytesPerLine);
    for (let i = 0; i < extraFeedRows; i++) {
      paddedLines.push(blankLine);
    }
    while (paddedLines.length < minRows) {
      paddedLines.push(blankLine);
    }

    const raster = new Uint8Array(paddedLines.length * bytesPerLine);
    for (let row = 0; row < paddedLines.length; row++) {
      const line = paddedLines[row];
      if (line.length !== bytesPerLine) {
        throw new Error(
          `Thermal print line must be exactly ${bytesPerLine} bytes (${bytesPerLine * 8} dots), got ${line.length}`
        );
      }
      raster.set(line, row * bytesPerLine);
    }
    const rasterChunks = chunkBytes(raster, chunkSize);

    return {
      totalRows: paddedLines.length,
      intensity,
      initPackets: [
        Mxw01Command.getStatus().serialize(),
        Mxw01Command.setIntensity(intensity).serialize(),
      ],
      printRequestPacket: Mxw01Command.printRequest(paddedLines.length).serialize(),
      rasterChunks,
      flushPacket: Mxw01Command.flushPrint().serialize(),
    };
  },
};
