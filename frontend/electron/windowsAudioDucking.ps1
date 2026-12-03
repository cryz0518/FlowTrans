$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public sealed class FlowTransAudioDucking
{
    private const int Render = 0;
    private const int ConsoleRole = 0;
    private const uint AllContexts = 23;
    private const int SessionActive = 1;
    private const int S_FALSE = 1;

    private sealed class Lease
    {
        public ISimpleAudioVolume Volume;
        public float Original;
        public float Applied;
    }

    private readonly Dictionary<string, Lease> leases = new Dictionary<string, Lease>();
    private readonly HashSet<string> userAdjusted = new HashSet<string>();
    private Guid eventContext = Guid.NewGuid();

    public void Apply(int percent, uint[] excludedProcesses)
    {
        if (percent == 100)
        {
            Restore();
            return;
        }

        var excluded = new HashSet<uint>(excludedProcesses);
        var selected = new HashSet<string>();
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        IMMDevice device = null;
        object manager = null;
        IAudioSessionEnumerator sessions = null;
        try
        {
            Check(enumerator.GetDefaultAudioEndpoint(Render, ConsoleRole, out device));
            Guid managerId = typeof(IAudioSessionManager2).GUID;
            Check(device.Activate(ref managerId, AllContexts, IntPtr.Zero, out manager));
            Check(((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions));
            int count;
            Check(sessions.GetCount(out count));
            for (int index = 0; index < count; index++)
            {
                object session = null;
                bool retained = false;
                try
                {
                    if (sessions.GetSession(index, out session) == 0)
                        retained = Duck(session, excluded, selected, percent / 100f);
                }
                finally { if (!retained) Release(session); }
            }
            RestoreExcept(selected);
        }
        finally
        {
            Release(sessions);
            Release(manager);
            Release(device);
            Release(enumerator);
        }
    }

    // Return true when a newly acquired session reference belongs to a lease.
    private bool Duck(object session, HashSet<uint> excluded, HashSet<string> selected, float factor)
    {
        var control = session as IAudioSessionControl2;
        var volume = session as ISimpleAudioVolume;
        int state;
        uint processId;
        string id;
        float current;
        if (control == null || volume == null || control.GetState(out state) != 0 || state != SessionActive ||
            control.GetProcessId(out processId) != 0 || processId == 0 || excluded.Contains(processId) ||
            control.IsSystemSoundsSession() != S_FALSE ||
            control.GetSessionInstanceIdentifier(out id) != 0 || String.IsNullOrEmpty(id) ||
            userAdjusted.Contains(id) || volume.GetMasterVolume(out current) != 0) return false;

        Lease lease;
        if (leases.TryGetValue(id, out lease) && !SameVolume(current, lease.Applied))
        {
            userAdjusted.Add(id);
            leases.Remove(id);
            Release(lease.Volume);
            return false;
        }

        float target = (lease == null ? current : lease.Original) * factor;
        if (SameVolume(target, current))
        {
            if (lease != null) selected.Add(id);
            return false;
        }

        if (volume.SetMasterVolume(target, ref eventContext) != 0) return false;
        if (lease == null)
        {
            leases.Add(id, new Lease { Volume = volume, Original = current, Applied = target });
            selected.Add(id);
            return true;
        }

        lease.Applied = target;
        selected.Add(id);
        return false;
    }

    public void Restore()
    {
        try { RestoreExcept(null); }
        finally { userAdjusted.Clear(); }
    }

    private void RestoreExcept(HashSet<string> selected)
    {
        bool failed = false;
        foreach (string id in new List<string>(leases.Keys))
        {
            if (selected != null && selected.Contains(id)) continue;
            Lease lease = leases[id];
            try
            {
                float current;
                int result = lease.Volume.GetMasterVolume(out current);
                if (result != 0 || (SameVolume(current, lease.Applied) &&
                    lease.Volume.SetMasterVolume(lease.Original, ref eventContext) != 0)) failed = true;
            }
            catch (COMException) { failed = true; }
            finally
            {
                leases.Remove(id);
                Release(lease.Volume);
            }
        }
        if (failed) throw new InvalidOperationException("Audio session restore failed");
    }

    private static bool SameVolume(float left, float right) { return Math.Abs(left - right) < 0.0001f; }
    private static void Check(int result) { if (result < 0) Marshal.ThrowExceptionForHR(result); }
    private static void Release(object value) { if (value != null) Marshal.ReleaseComObject(value); }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, uint state, out IntPtr endpoints);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint context, IntPtr activation, [MarshalAs(UnmanagedType.IUnknown)] out object api);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2
    {
        [PreserveSig] int GetAudioSessionControl(ref Guid session, uint flags, out IntPtr control);
        [PreserveSig] int GetSimpleAudioVolume(ref Guid session, uint flags, out ISimpleAudioVolume volume);
        [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator
    {
        [PreserveSig] int GetCount(out int count);
        [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2
    {
        [PreserveSig] int GetState(out int state);
        [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid context);
        [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
        [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid context);
        [PreserveSig] int GetGroupingParam(out Guid group);
        [PreserveSig] int SetGroupingParam(ref Guid group, ref Guid context);
        [PreserveSig] int RegisterAudioSessionNotification(IntPtr events);
        [PreserveSig] int UnregisterAudioSessionNotification(IntPtr events);
        [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetProcessId(out uint processId);
        [PreserveSig] int IsSystemSoundsSession();
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume
    {
        [PreserveSig] int SetMasterVolume(float level, ref Guid context);
        [PreserveSig] int GetMasterVolume(out float level);
    }
}
'@

$ducking = [FlowTransAudioDucking]::new()
try {
    [Console]::WriteLine('ready')
    while ($null -ne ($line = [Console]::ReadLine())) {
        try {
            $command = ConvertFrom-Json -InputObject $line
            $percent = $command.percent
            if (($percent -isnot [int] -and $percent -isnot [long]) -or $percent -lt 0 -or $percent -gt 100 -or
                $command.excludePids -isnot [array]) { throw 'Invalid audio ducking command' }

            $excludePids = [System.Collections.Generic.List[uint32]]::new()
            foreach ($excludedProcess in $command.excludePids) {
                if (($excludedProcess -isnot [int] -and $excludedProcess -isnot [long]) -or
                    $excludedProcess -lt 1 -or $excludedProcess -gt [uint32]::MaxValue) { throw 'Invalid process identifier' }
                $excludePids.Add([uint32]$excludedProcess)
            }
            $ducking.Apply($percent, $excludePids.ToArray())
            [Console]::WriteLine('ok')
        } catch {
            try { $ducking.Restore() } catch { }
            [Console]::WriteLine('error')
        }
    }
} finally {
    try { $ducking.Restore() } catch { }
}
