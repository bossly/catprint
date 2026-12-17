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
    expect(Mxw01Command.energyLevelToIntensity(0x2000)).toBe(60);
    expect(Mxw01Command.energyLevelToIntensity(0x7000)).toBe(90);
    expect(Mxw01Command.energyLevelToIntensity(0xffff)).toBe(145);
  });

  it('pads short jobs to MXW01_MIN_ROWS (90) and preserves LSB-first raster byte order', () => {
    const line0 = new Uint8Array(48);
    line0[0] = 0x01; // pixel 0 -> LSB 0x01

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
    expect(job.rasterChunks[0][0]).toBe(0x01);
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

    // Raster data (90 rows * 48 bytes = 4320 bytes, LSB-first) goes to AE03
    const totalRasterBytes = ae03.writes.reduce((sum, w) => sum + w.length, 0);
    expect(totalRasterBytes).toBe(90 * 48);
    expect(ae03.writes[0][0]).toBe(0x01);
  });

  function createAe30MockSetup(deviceName: string) {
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

    const device = {
      name: deviceName,
      gatt: {
        connected: true,
        connect: vi.fn(async () => mockServer),
        disconnect: vi.fn(),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as BluetoothDevice;

    return { device, ae01, ae03 };
  }

  it('auto-detects cat protocol on MX06 even when AE03 is exposed', async () => {
    const { device, ae01, ae03 } = createAe30MockSetup('MX06');
    const service = new CatPrinterService({ lineDelayMs: 0, feedAfterPrint: false });
    await service.connectToDevice(device);

    expect(service.detectedProtocol).toBe('cat');
    expect(service.resolvedProtocol).toBe('cat');

    const line = new Uint8Array(48);
    line[0] = 0x80;
    await service.printLines([line]);

    // 4 Cat init packets (0xA3, 0xA4, 0xAF, 0xBE) + 1 printLine (0xA2) on AE01 with 0x51 0x78 framing
    expect(ae01.writes.map((w) => w[2])).toEqual([0xa3, 0xa4, 0xaf, 0xbe, 0xa2]);
    expect(ae01.writes.every((w) => w[0] === 0x51 && w[1] === 0x78)).toBe(true);

    // AE03 must remain unused for Cat/FunPrint printers
    expect(ae03.writes.length).toBe(0);
  });

  it('allows manual mxw01 protocol override on non-MXW01 device with AE01 + AE03', async () => {
    const { device, ae01, ae03 } = createAe30MockSetup('CustomPrinter');
    const service = new CatPrinterService({
      protocol: 'mxw01',
      lineDelayMs: 0,
      feedAfterPrint: false,
    });
    await service.connectToDevice(device);

    expect(service.detectedProtocol).toBe('cat');
    expect(service.resolvedProtocol).toBe('mxw01');

    const line = new Uint8Array(48);
    line[0] = 0x01;
    await service.printLines([line]);

    expect(ae01.writes.map((w) => w[2])).toEqual([0xa1, 0xa2, 0xa9, 0xad]);
    expect(ae01.writes.every((w) => w[0] === 0x22 && w[1] === 0x21)).toBe(true);
    expect(ae03.writes.reduce((sum, w) => sum + w.length, 0)).toBe(90 * 48);
    expect(ae03.writes[0][0]).toBe(0x01);
  });
});
