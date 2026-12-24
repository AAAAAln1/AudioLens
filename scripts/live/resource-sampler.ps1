param(
    [Parameter(Mandatory)][string]$Roots,
    [Parameter(Mandatory)][int]$Collector,
    [Parameter(Mandatory)][int]$Seconds
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($Roots -notmatch '^[1-9][0-9]*(,[1-9][0-9]*)*$' -or $Collector -le 0 -or $Seconds -lt 1) {
    throw 'Invalid sampler arguments'
}
$rootIds = [int[]]($Roots -split ',')
if ($rootIds -contains $Collector -or $rootIds -contains $PID) { throw 'Collector cannot be a root' }
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AudioLensTree {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry {
        public uint Size, Usage;
        public int Pid;
        public IntPtr Heap;
        public uint Module, Threads;
        public int Parent, Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 520)] public byte[] Unused;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint id);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Process32FirstW(SafeFileHandle handle, ref Entry entry);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool Process32NextW(SafeFileHandle handle, ref Entry entry);
    public static Dictionary<int,int> Parents() {
        var map = new Dictionary<int,int>();
        using (var handle = CreateToolhelp32Snapshot(2, 0)) {
            if (handle.IsInvalid) throw new Win32Exception();
            var row = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)), Unused = new byte[520] };
            if (!Process32FirstW(handle, ref row)) throw new Win32Exception();
            do { map.Add(row.Pid, row.Parent); } while (Process32NextW(handle, ref row));
            int error = Marshal.GetLastWin32Error();
            if (error != 18) throw new Win32Exception(error);
        }
        return map;
    }
}
'@
function Read-ProcessTree {
    $parents = [AudioLensTree]::Parents()
    $children = @{}
    foreach ($id in $parents.Keys) {
        $parent = $parents[$id]
        if (-not $children.ContainsKey($parent)) { $children[$parent] = [Collections.Generic.List[int]]::new() }
        $children[$parent].Add($id)
    }
    $seen = @{}
    $queue = [Collections.Generic.Queue[int]]::new()
    foreach ($id in $rootIds) { $queue.Enqueue($id) }
    while ($queue.Count) {
        $id = $queue.Dequeue()
        if ($id -eq $Collector -or $id -eq $PID -or $seen.ContainsKey($id)) { continue }
        if (-not $parents.ContainsKey($id)) { throw 'Missing root process' }
        $parent = $parents[$id]
        $target = [Diagnostics.Process]::GetProcessById($id)
        try {
            $created = $target.StartTime.ToUniversalTime().Ticks
            # A stale parent PID can refer to a newer process than the child.
            if ($rootIds -notcontains $id -and $created -lt $seen[$parent]) { continue }
            $seen[$id] = $created
            $cpu = $target.TotalProcessorTime
            $threads = $target.Threads
            if ($null -eq $cpu -or $null -eq $threads) { throw 'Unavailable process counters' }
            $row = [pscustomobject]@{
                pid = $id
                parentPid = $parent
                startUtcTicks = $created.ToString()
                cpuTimeNs = $cpu.Ticks * 100L
                privateCommitBytes = $target.PrivateMemorySize64
                workingSetBytes = $target.WorkingSet64
                threads = $threads.Count
                handles = $target.HandleCount
            }
            if ($target.HasExited) { throw 'Target exited during snapshot' }
            $row
        } finally {
            $target.Dispose()
        }
        foreach ($childId in $children[$id]) { $queue.Enqueue($childId) }
    }
}

# Use the same local monotonic origin for the whole run, including the initial snapshot.
$clock = [Diagnostics.Stopwatch]::StartNew()
for ($index = 0; $index -le $Seconds; $index++) {
    if ($index -gt 0) {
        $due = $origin + $index * 10000000L
        while (($remaining = $due - $clock.Elapsed.Ticks) -gt 0) {
            [Threading.Thread]::Sleep([int][Math]::Ceiling($remaining / 10000.0))
        }
    }
    $begin = $clock.Elapsed.Ticks
    $processes = @(Read-ProcessTree)
    $end = $clock.Elapsed.Ticks
    if ($index -eq 0) { $origin = $end }
    $frame = @{
        index = $index
        queryStartNs = $begin * 100L
        monotonicNs = $end * 100L
        processes = $processes
    }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $frame -Depth 4 -Compress))
}
