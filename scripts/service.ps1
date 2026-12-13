$ErrorActionPreference = 'Stop'
try {
    $request = [Console]::In.ReadToEnd().TrimStart([char]0xFEFF) | ConvertFrom-Json
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $name = "Gemini-chan Companion ($($identity.User.Value))"
    $existing = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
    switch ($request.operation) {
        'status' {
            if (!$existing) { [Console]::Write('not installed') }
            elseif ($existing.State -eq 'Running') { [Console]::Write('running') }
            else { [Console]::Write('stopped') }
        }
        'install' {
            if ($existing.State -in 'Running', 'Queued') { Stop-ScheduledTask -InputObject $existing }
            $action = New-ScheduledTaskAction -Execute $request.executable -Argument $request.arguments
            $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
            $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
            $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
                -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
            Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -Trigger $trigger `
                -Principal $principal -Settings $settings -Force | Out-Null
            Start-ScheduledTask -TaskName $name -TaskPath '\'
        }
        'uninstall' {
            if ($existing) {
                if ($existing.State -in 'Running', 'Queued') { Stop-ScheduledTask -InputObject $existing }
                Unregister-ScheduledTask -InputObject $existing -Confirm:$false
            }
        }
        default { exit 1 }
    }
} catch { exit 1 }
