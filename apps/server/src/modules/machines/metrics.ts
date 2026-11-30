import type { MachineMetrics } from '@nd/shared';
import type { MachineRow } from '../../db/schema.js';
import { encodePowerShell, runRemote } from '../../lib/ssh.js';

const METRICS_TIMEOUT_MS = 6_000;

// One SSH round-trip gathers everything from /proc, free, df, top and the thermal zones.
const LINUX_SCRIPT = [
  // Force numeric output with dot decimals (top prints "100,0 id" under some locales).
  'export LC_ALL=C',
  "echo \"load=$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)\"",
  'echo "mem=$(free -b 2>/dev/null | awk \'/^Mem:/{print $2" "$3}\')"',
  'echo "disk=$(df -P -B1 / 2>/dev/null | awk \'NR==2{print $2" "$3}\')"',
  'echo "uptime=$(cut -d. -f1 /proc/uptime 2>/dev/null)"',
  'echo "cpu=$(top -bn1 2>/dev/null | awk \'/Cpu\\(s\\)|%Cpu/{print; exit}\')"',
  'echo "temp=$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1)"',
].join('\n');

const MACOS_SCRIPT = [
  'export LC_ALL=C',
  "echo \"load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2\" \"$3\" \"$4}')\"",
  'memtotal=$(sysctl -n hw.memsize 2>/dev/null)',
  'pagesize=$(sysctl -n hw.pagesize 2>/dev/null)',
  "usedpages=$(vm_stat 2>/dev/null | awk '/Pages active/{a=$3} /Pages wired down/{w=$4} /Pages occupied by compressor/{c=$5} END{print a+w+c}')",
  'echo "mem=$memtotal $((usedpages*pagesize))"',
  // BSD df has no -B1; -k gives 1024-byte blocks, so convert to bytes.
  'echo "disk=$(df -P -k / 2>/dev/null | awk \'NR==2{print $2*1024" "$3*1024}\')"',
  "echo \"uptime=$(($(date +%s) - $(sysctl -n kern.boottime 2>/dev/null | awk '{print $4}' | tr -d ,)))\"",
  'echo "cpu=$(top -l 1 -n 0 2>/dev/null | awk \'/CPU usage/{print; exit}\')"',
  "echo \"temp=$(osx-cpu-temp 2>/dev/null | tr -dc '0-9.')\"",
].join('\n');

const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$os = Get-CimInstance Win32_OperatingSystem',
  '$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
  '$disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'C:\'"',
  '$tempK = (Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature | Measure-Object -Property CurrentTemperature -Maximum).Maximum',
  '$temp = if ($tempK) { [math]::Round(($tempK / 10) - 273.15, 1) } else { $null }',
  '$obj = [pscustomobject]@{',
  '  cpu = $cpu',
  '  memTotal = [double]$os.TotalVisibleMemorySize * 1KB',
  '  memUsed = ([double]$os.TotalVisibleMemorySize - [double]$os.FreePhysicalMemory) * 1KB',
  '  diskTotal = [double]$disk.Size',
  '  diskUsed = [double]$disk.Size - [double]$disk.FreeSpace',
  '  uptime = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds',
  '  temp = $temp',
  '}',
  '$obj | ConvertTo-Json -Compress',
].join('\n');

function numeric(value: string | number | undefined | null): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseCpuPercent(line: string | undefined): number | null {
  if (!line) {
    return null;
  }
  // Linux: "%Cpu(s): ... 98.4 id"; macOS: "CPU usage: ... 90.62% idle".
  const match = /([\d.]+)\s*%?\s*id/i.exec(line);
  if (!match) {
    return null;
  }
  const idle = Number(match[1]);
  if (!Number.isFinite(idle)) {
    return null;
  }
  return Math.min(100, Math.max(0, Math.round((100 - idle) * 10) / 10));
}

function parseTemperature(raw: string | undefined): number | null {
  const value = numeric(raw);
  if (value === null || value <= 0) {
    return null;
  }
  // thermal_zone files are millidegrees; some drivers already report degrees.
  const celsius = value > 200 ? value / 1000 : value;
  return Math.round(celsius * 10) / 10;
}

/** Parses the `key=value` output of the Linux/macOS script. Exported for tests. */
export function parseMetricsOutput(output: string): Omit<MachineMetrics, 'collectedAt'> {
  const values = new Map<string, string>();
  for (const line of output.split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) {
      continue;
    }
    values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
  }

  const load = (values.get('load') ?? '').split(/\s+/).filter(Boolean);
  const memory = (values.get('mem') ?? '').split(/\s+/).filter(Boolean);
  const disk = (values.get('disk') ?? '').split(/\s+/).filter(Boolean);

  return {
    cpuPercent: parseCpuPercent(values.get('cpu')),
    memoryUsedBytes: numeric(memory[1]),
    memoryTotalBytes: numeric(memory[0]),
    load1: numeric(load[0]),
    load5: numeric(load[1]),
    load15: numeric(load[2]),
    storageUsedBytes: numeric(disk[1]),
    storageTotalBytes: numeric(disk[0]),
    temperatureC: parseTemperature(values.get('temp')),
    uptimeSeconds: numeric(values.get('uptime')),
  };
}

interface WindowsMetricsPayload {
  cpu?: number | null;
  memTotal?: number | null;
  memUsed?: number | null;
  diskTotal?: number | null;
  diskUsed?: number | null;
  uptime?: number | null;
  temp?: number | null;
}

/** Parses the JSON emitted by the Windows PowerShell script. Exported for tests. */
export function parseWindowsMetricsOutput(output: string): Omit<MachineMetrics, 'collectedAt'> {
  const raw = JSON.parse(output) as WindowsMetricsPayload;
  return {
    cpuPercent: numeric(raw.cpu),
    memoryUsedBytes: numeric(raw.memUsed),
    memoryTotalBytes: numeric(raw.memTotal),
    // Windows has no Unix-style load average.
    load1: null,
    load5: null,
    load15: null,
    storageUsedBytes: numeric(raw.diskUsed),
    storageTotalBytes: numeric(raw.diskTotal),
    temperatureC: numeric(raw.temp),
    uptimeSeconds: numeric(raw.uptime),
  };
}

export interface MachineMetricsResult {
  status: 'online' | 'offline';
  liveMetrics: MachineMetrics | null;
  metricsError: string | null;
}

function failure(error: string | null, stderr: string, code: number | null): MachineMetricsResult {
  return {
    status: 'offline',
    liveMetrics: null,
    metricsError: error ?? (stderr.trim() || `Metrics command exited with code ${code}`),
  };
}

/** Collects live stats from a machine over SSH, using the tooling of its OS. Never throws. */
export async function collectMachineMetrics(machine: MachineRow): Promise<MachineMetricsResult> {
  const result =
    machine.os === 'windows'
      ? await runRemote(
          machine,
          'C:\\',
          'powershell',
          ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
          { timeoutMs: METRICS_TIMEOUT_MS },
        )
      : await runRemote(machine, '/', 'sh', [
          '-c',
          machine.os === 'macos' ? MACOS_SCRIPT : LINUX_SCRIPT,
        ], { timeoutMs: METRICS_TIMEOUT_MS });

  if (result.error) {
    return failure(result.error, result.stderr, result.code);
  }
  if (result.code !== 0) {
    return failure(null, result.stderr, result.code);
  }

  try {
    const parsed =
      machine.os === 'windows'
        ? parseWindowsMetricsOutput(result.stdout)
        : parseMetricsOutput(result.stdout);
    return {
      status: 'online',
      liveMetrics: { ...parsed, collectedAt: new Date().toISOString() },
      metricsError: null,
    };
  } catch (error) {
    return {
      status: 'online',
      liveMetrics: null,
      metricsError: `Could not parse metrics: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
