import { describe, expect, it } from 'vitest';
import {
  chunkBytes,
  lsbLinesToMsbRaster,
  LuckPrinterCommand,
  reverseByteBits,
} from '../src/protocol/luckPrinterCommand.ts';
import { CatPrinterService } from '../src/service/catPrinterService.ts';

describe('LuckPrinterProtocol (FICHERO CRAFTS&CO|4777)', () => {
  it('reverses bit order from LSB-first to MSB-first accurately', () => {
    expect(reverseByteBits(0x00)).toBe(0x00);
    expect(reverseByteBits(0xff)).toBe(0xff);
    expect(reverseByteBits(0x01)).toBe(0x80); // pixel 0 -> bit 7
    expect(reverseByteBits(0x80)).toBe(0x01); // pixel 7 -> bit 0
    expect(reverseByteBits(0x81)).toBe(0x81); // pixels 0 & 7
    expect(reverseByteBits(0x0f)).toBe(0xf0); // pixels 0..3 -> bits 7..4
    expect(reverseByteBits(0b10110010)).toBe(0b01001101);
  });

  it('converts 48-byte LSB-first lines into contiguous MSB-first raster buffer', () => {
    const line0 = new Uint8Array(48);
    line0[0] = 0x01; // pixel 0
    line0[47] = 0x0f;

    const line1 = new Uint8Array(48).fill(0xaa); // 10101010 -> 01010101 (0x55)

    const raster = lsbLinesToMsbRaster([line0, line1], 48);
    expect(raster.length).toBe(96);
    expect(raster[0]).toBe(0x80);
    expect(raster[47]).toBe(0xf0);
    expect(raster[48]).toBe(0x55);
    expect(raster[95]).toBe(0x55);
  });

  it('rejects thermal lines with unexpected byte width', () => {
    expect(() => lsbLinesToMsbRaster([new Uint8Array(12)], 48)).toThrow(
      /must be exactly 48 bytes/
    );
  });

  it('encodes ESC/POS GS v 0 raster image headers in little-endian', () => {
    // 48 bytes wide (0x30, 0x00), 120 lines high (0x78, 0x00)
    expect(Array.from(LuckPrinterCommand.rasterImageHeader(48, 120))).toEqual([
      0x1d, 0x76, 0x30, 0x00, 0x30, 0x00, 0x78, 0x00,
    ]);

    // 48 bytes wide, 300 lines high (0x2C, 0x01)
    expect(Array.from(LuckPrinterCommand.rasterImageHeader(48, 300))).toEqual([
      0x1d, 0x76, 0x30, 0x00, 0x30, 0x00, 0x2c, 0x01,
    ]);
  });

  it('produces Lujiang (F103/F145) and AiYin (FE01/FE45) enable/stop sequences', () => {
    expect(Array.from(LuckPrinterCommand.enablePrinter('lujiang'))).toEqual([
      0x10, 0xff, 0xf1, 0x03,
    ]);
    expect(Array.from(LuckPrinterCommand.stopPrinter('lujiang'))).toEqual([
      0x10, 0xff, 0xf1, 0x45,
    ]);

    expect(Array.from(LuckPrinterCommand.enablePrinter('aiyin'))).toEqual([
      0x10, 0xff, 0xfe, 0x01,
    ]);
    expect(Array.from(LuckPrinterCommand.stopPrinter('aiyin'))).toEqual([
      0x10, 0xff, 0xfe, 0x45,
    ]);
  });

  it('maps 16-bit energy levels to LuckPrinter density levels (0, 1, 2)', () => {
    expect(LuckPrinterCommand.energyLevelToDensity(0x2000)).toBe(0);
    expect(LuckPrinterCommand.energyLevelToDensity(0x7000)).toBe(1);
    expect(LuckPrinterCommand.energyLevelToDensity(0xd000)).toBe(2);
    expect(Array.from(LuckPrinterCommand.setDensity(2))).toEqual([0x10, 0xff, 0x10, 0x00, 0x02]);
  });

  it('splits feed dots > 255 into multiple ESC J commands', () => {
    expect(LuckPrinterCommand.feedDots(0)).toEqual([]);
    expect(LuckPrinterCommand.feedDots(80).map((p) => Array.from(p))).toEqual([[0x1b, 0x4a, 80]]);
    expect(LuckPrinterCommand.feedDots(300).map((p) => Array.from(p))).toEqual([
      [0x1b, 0x4a, 255],
      [0x1b, 0x4a, 45],
    ]);
  });

  it('chunks payloads into MTU-safe slices', () => {
    const data = new Uint8Array(250);
    const chunks = chunkBytes(data, 100);
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 50]);
  });

  it('builds a full print job with init, chunked GS v 0 raster, feed, and stop', () => {
    const lines = [new Uint8Array(48).fill(0x01), new Uint8Array(48).fill(0x02)];
    const job = LuckPrinterCommand.buildPrintJob({
      lines,
      variant: 'lujiang',
      density: 1,
      chunkSize: 64,
      feedAfterPrint: true,
      feedDots: 64,
    });

    // Init: wake (12 nulls), density, enable
    expect(job.initPackets.length).toBe(3);
    expect(job.initPackets[0].length).toBe(12);
    expect(Array.from(job.initPackets[1])).toEqual([0x10, 0xff, 0x10, 0x00, 0x01]);
    expect(Array.from(job.initPackets[2])).toEqual([0x10, 0xff, 0xf1, 0x03]);

    // Raster: 8-byte header + 96-byte payload = 104 bytes -> chunks of 64 and 40
    expect(job.rasterChunks.map((c) => c.length)).toEqual([64, 40]);
    expect(Array.from(job.rasterChunks[0].slice(0, 8))).toEqual([
      0x1d, 0x76, 0x30, 0x00, 0x30, 0x00, 0x02, 0x00,
    ]);
    // First raster byte (0x01 reversed -> 0x80)
    expect(job.rasterChunks[0][8]).toBe(0x80);

    // Finish: ESC J 64 + stop
    expect(job.finishPackets.map((p) => Array.from(p))).toEqual([
      [0x1b, 0x4a, 64],
      [0x10, 0xff, 0xf1, 0x45],
    ]);
  });

  it('exposes FICHERO / CRAFTS prefixes and FF00/FF02 UUIDs on CatPrinterService', () => {
    expect(CatPrinterService.SERVICE_UUID_FF00).toBe('0000ff00-0000-1000-8000-00805f9b34fb');
    expect(CatPrinterService.CHAR_UUID_FF02).toBe('0000ff02-0000-1000-8000-00805f9b34fb');
    expect(CatPrinterService.KNOWN_NAME_PREFIXES).toContain('FICHERO');
    expect(CatPrinterService.KNOWN_NAME_PREFIXES).toContain('CRAFTS');
  });
});
