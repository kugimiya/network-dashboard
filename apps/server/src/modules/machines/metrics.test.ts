import { describe, expect, it } from 'vitest';
import { parseMetricsOutput, parseWindowsMetricsOutput } from './metrics.js';

describe('machine metrics parsing', () => {
  it('parses the metrics shell output into typed values', () => {
    const output = [
      'load=0.52 0.58 0.59',
      'mem=8589934592 2147483648',
      'disk=107374182400 53687091200',
      'uptime=123456',
      'cpu=%Cpu(s):  1.2 us,  0.3 sy,  0.0 ni, 98.4 id,  0.1 wa',
      'temp=55000',
    ].join('\n');

    expect(parseMetricsOutput(output)).toEqual({
      cpuPercent: 1.6,
      memoryUsedBytes: 2_147_483_648,
      memoryTotalBytes: 8_589_934_592,
      load1: 0.52,
      load5: 0.58,
      load15: 0.59,
      storageUsedBytes: 53_687_091_200,
      storageTotalBytes: 107_374_182_400,
      temperatureC: 55,
      uptimeSeconds: 123_456,
    });
  });

  it('supports Celsius thermal zones and missing sources', () => {
    const output = ['load=1.00 0.50 0.25', 'temp=48.5'].join('\n');
    const metrics = parseMetricsOutput(output);

    expect(metrics.temperatureC).toBe(48.5);
    expect(metrics.cpuPercent).toBeNull();
    expect(metrics.memoryTotalBytes).toBeNull();
    expect(metrics.storageTotalBytes).toBeNull();
  });

  it('parses the Windows PowerShell JSON payload', () => {
    const output = JSON.stringify({
      cpu: 12.5,
      memTotal: 17_179_869_184,
      memUsed: 4_294_967_296,
      diskTotal: 512_110_190_592,
      diskUsed: 128_849_018_880,
      uptime: 360_000,
      temp: 45.5,
    });

    expect(parseWindowsMetricsOutput(output)).toEqual({
      cpuPercent: 12.5,
      memoryUsedBytes: 4_294_967_296,
      memoryTotalBytes: 17_179_869_184,
      load1: null,
      load5: null,
      load15: null,
      storageUsedBytes: 128_849_018_880,
      storageTotalBytes: 512_110_190_592,
      temperatureC: 45.5,
      uptimeSeconds: 360_000,
    });
  });
});
