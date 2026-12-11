import { describe, expect, it, vi } from 'vitest';
import { calculateCRC8 } from '../src/protocol/crc8.ts';
import {
  MXW01_MIN_ROWS,
  Mxw01Command,
  Mxw01CommandId,
  Mxw01Packet,
} from '../src/protocol/mxw01Command.ts';
import { CatPrinterService } from '../src/service/catPrinterService.ts';

function createMockCharacteristic(uuid: string, props: Partial<BluetoothCharacteristicProperties>) {
  const writes: Uint8Array[] = [];
  const listeners = new Map<string, Set<(e: Event) => void>>();
  const char = {
    uuid,
    properties: {
      broadcast: false,
      read: false,
      writeWithoutResponse: false,
      write: false,
      notify: false,
      indicate: false,
      authenticatedSignedWrites: false,
      reliableWrite: false,
      writableAuxiliaries: false,
      ...props,
    },
    writeValueWithoutResponse: vi.fn(async (buf: ArrayBuffer) => {
      writes.push(new Uint8Array(buf));
    }),
    writeValueWithResponse: vi.fn(async (buf: ArrayBuffer) => {
      writes.push(new Uint8Array(buf));
    }),
    startNotifications: vi.fn(async () => char),
    addEventListener: vi.fn((type: string, cb: (e: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    }),
    removeEventListener: vi.fn((type: string, cb: (e: Event) => void) => {
      listeners.get(type)?.delete(cb);
    }),
    writes,
  };
  return char;
}

describe('Mxw01Protocol (0x2221 + AE03)', () => {
  it('serializes Mxw01Packet with 0x22 0x21 header, LE length, CRC-8, and 0xFF footer', () => {
    const payload = new Uint8Array([0x5d]);
    const packet = new Mxw01Packet(Mxw01CommandId.SET_INTENSITY, payload).serialize();

    expect(Array.from(packet)).toEqual([
      0x22,
      0x21,
      0xa2,
      0x00,
      0x01,
      0x00,
      0x5d,
      calculateCRC8(payload),
      0xff,
    ]);
  });

  it('builds printRequest (0xA9), getStatus (0xA1), and flushPrint (0xAD) packets', () => {
    const status = Mxw01Command.getStatus().serialize();
    expect(status[2]).toBe(0xa1);
    expect(Array.from(status.slice(4, 7))).toEqual([0x01, 0x00, 0x00]);

    const printReq = Mxw01Command.printRequest(184).serialize();
    expect(printReq[2]).toBe(0xa9);
    expect(Array.from(printReq.slice(4, 10))).toEqual([0x04, 0x00, 184, 0x00, 0x30, 0x00]);

    const flush = Mxw01Command.flushPrint().serialize();
    expect(flush[2]).toBe(0xad);
    expect(Array.from(flush.slice(4, 7))).toEqual([0x01, 0x00, 0x00]);
  });

  it('maps 16-bit energyLevel into safe MXW01 intensity range', () => {
    expect(Mxw01Command.energyLevelToIntensity(0x2000)).toBe(45);
    expect(Mxw01Command.energyLevelToIntensity(0x7000)).toBeGreaterThanOrEqual(70);
    expect(Mxw01Command.energyLevelToIntensity(0xffff)).toBe(130);
  });

  it('pads short jobs to MXW01_MIN_ROWS (90) and converts LSB-first lines to MSB-first raster', () => {
    const line0 = new Uint8Array(48);
    line0[0] = 0x01; // pixel 0 -> MSB 0x80

    const job = Mxw01Command.buildPrintJob({
      lines: [line0],
      intensity: 0x5d,
      feedAfterPrint: false,
      chunkSize: 480,
    });

    expect(job.totalRows).toBe(MXW01_MIN_ROWS);
    expect(job.initPackets.length).toBe(2);
    expect(job.printRequestPacket[6]).toBe(90);
    expect(job.rasterChunks.reduce((sum, c) => sum + c.length, 0)).toBe(90 * 48);
    expect(job.rasterChunks[0][0]).toBe(0x80);
  });

  it('appends trailing feedRows when feedAfterPrint is enabled', () => {
    const lines = Array.from({ length: 100 }, () => new Uint8Array(48));
    const job = Mxw01Command.buildPrintJob({
      lines,
      feedAfterPrint: true,
      feedRows: 80,
    });

    expect(job.totalRows).toBe(180);
    expect(job.rasterChunks.reduce((sum, c) => sum + c.length, 0)).toBe(180 * 48);
  });

  it('auto-detects mxw01 on AE30 with AE01 + AE03 and routes control vs raster writes', async () => {
    const ae01 = createMockCharacteristic(CatPrinterService.CHAR_UUID_AE01, {
      writeWithoutResponse: true,
    });
    const ae02 = createMockCharacteristic(CatPrinterService.CHAR_UUID_AE02, {
      notify: true,
    });
    const ae03 = createMockCharacteristic(CatPrinterService.CHAR_UUID_AE03, {
      writeWithoutResponse: true,
    });

    const mockServer = {
      connected: true,
      getPrimaryService: vi.fn(async (uuid: string) => {
        if (uuid === CatPrinterService.SERVICE_UUID_AE30) {
          return {
            getCharacteristics: vi.fn(async () => [ae01, ae02, ae03]),
          };
        }
        throw new Error('Service not found');
      }),
    };

    const mockDevice = {
      name: 'MXW01',
      gatt: {
        connected: true,
        connect: vi.fn(async () => mockServer),
        disconnect: vi.fn(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as BluetoothDevice;

    const service = new CatPrinterService({ lineDelayMs: 0, feedAfterPrint: false });
    await service.connectToDevice(mockDevice);

    expect(service.detectedProtocol).toBe('mxw01');
    expect(service.resolvedProtocol).toBe('mxw01');

    const line = new Uint8Array(48);
    line[0] = 0x01;
    await service.printLines([line]);

    // Control commands (0xA1, 0xA2, 0xA9, 0xAD) go to AE01
    expect(ae01.writes.map((w) => w[2])).toEqual([0xa1, 0xa2, 0xa9, 0xad]);
    expect(ae01.writes.every((w) => w[0] === 0x22 && w[1] === 0x21)).toBe(true);

    // Raster data (90 rows * 48 bytes = 4320 bytes, MSB-first) goes to AE03
    const totalRasterBytes = ae03.writes.reduce((sum, w) => sum + w.length, 0);
    expect(totalRasterBytes).toBe(90 * 48);
    expect(ae03.writes[0][0]).toBe(0x80);
  });
});
