import { spawn } from 'node:child_process'
import * as grpc from '@grpc/grpc-js'
import { processEnvironment, runProcess } from './execution/process.js'
import { serviceError } from './rpc-errors.js'

export async function openFileManager(path: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason
  const [command, args] = process.platform === 'win32'
    ? ['explorer.exe', [path]] as const
    : process.platform === 'darwin'
      ? ['open', [path]] as const
      : ['xdg-open', [path]] as const
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, { detached: true, env: processEnvironment(), shell: false, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      accept()
    })
  })
}

export async function chooseFolder(allowedParent: string, signal: AbortSignal, consent = false): Promise<string | null> {
  const [command, args, extraEnv] = folderCommand(allowedParent, consent)
  const result = await runProcess(command, args, allowedParent, 600000, 65536, signal, {}, undefined, extraEnv)
  if (result.cancelled) throw serviceError('Folder selection was cancelled before completion.', grpc.status.CANCELLED)
  if (result.timedOut) throw serviceError('Folder selection timed out. Please try again.', grpc.status.DEADLINE_EXCEEDED)
  if (result.startError !== null) throw serviceError('Could not start the native folder picker. Check that the desktop dialog utility is installed.', grpc.status.INTERNAL)
  if (result.exitCode !== 0 || result.signal !== null) {
    if (process.platform === 'darwin' && result.stderr.includes('(-128)')) return null
    if (process.platform === 'linux' && result.exitCode === 1) return null
    throw serviceError('The native folder picker failed. Make sure Executor is running in an interactive desktop session.', grpc.status.INTERNAL)
  }
  const value = result.stdout.trim()
  return value === '' || value === 'CANCELLED' ? null : value
}

function folderCommand(allowedParent: string, consent: boolean): readonly [string, readonly string[], Readonly<Record<string, string>>] {
  if (process.platform === 'win32') {
    // Pass the initial directory via environment variable (not interpolated into PowerShell source)
    // so quotes, Unicode smart quotes, or special characters in the path can never escape the script.
    const onSelected = consent
      ? "$answer=[System.Windows.Forms.MessageBox]::Show($owner,('Allow Lens to list, read, search, create and edit files in this folder and its subfolders?'+[Environment]::NewLine+[Environment]::NewLine+$d.SelectedPath+[Environment]::NewLine+[Environment]::NewLine+'Only approve folders you trust Lens to access. This does not grant administrator privileges.'),'Allow Lens folder access?',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Warning,[System.Windows.Forms.MessageBoxDefaultButton]::Button2); if($answer -eq 'Yes'){[Console]::Write($d.SelectedPath)}else{[Console]::Write('CANCELLED')}"
      : '[Console]::Write($d.SelectedPath)'
    const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Add-Type -AssemblyName System.Windows.Forms; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $owner.FormBorderStyle='None'; $owner.Width=1; $owner.Height=1; $owner.StartPosition='CenterScreen'; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='Choose a Lens Workspace folder'; $d.SelectedPath=$env:LENS_INITIAL_DIR; try { $owner.Show(); $owner.Activate(); if($d.ShowDialog($owner) -eq 'OK'){${onSelected}}else{[Console]::Write('CANCELLED')} } finally { $d.Dispose(); $owner.Dispose() }`
    return ['powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', script], { LENS_INITIAL_DIR: allowedParent }]
  }
  if (process.platform === 'darwin') {
    return ['osascript', ['-e', consent
      ? 'set chosenFolder to POSIX path of (choose folder)\ndisplay dialog "Allow Lens to list, read, search, create and edit files in this folder and its subfolders?" & return & return & chosenFolder buttons {"Cancel", "Allow"} default button "Cancel" cancel button "Cancel" with icon caution\nreturn chosenFolder'
      : 'POSIX path of (choose folder)'], {}]
  }
  if (consent) throw serviceError('Local folder consent currently requires Windows or macOS.', grpc.status.UNIMPLEMENTED)
  return ['zenity', ['--file-selection', '--directory', `--filename=${allowedParent}/`], {}]
}
