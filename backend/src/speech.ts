import { spawn } from 'node:child_process';
import { join } from 'node:path';

const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const encoding = '[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);';

function runSpeech(script: string, input: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', encoding + script], {
      windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => { output += text; });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
    child.once('error', reject);
    child.once('close', (status) => {
      if (status === 0) resolve(output.trim());
      else reject(new Error('Windows speech is unavailable. Check your microphone and installed Windows speech language.'));
    });
  });
}

export function listen(signal: AbortSignal) {
  if(process.platform!=='win32') throw new Error('Voice dictation is available on Windows. Type a request on this platform.');
  return runSpeech(`
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Speech
    $voice = New-Object System.Speech.Recognition.SpeechRecognitionEngine
    try {
      $dictation = New-Object System.Speech.Recognition.DictationGrammar
      $dictation.Weight = 0.6
      $voice.LoadGrammar($dictation)
      $choices = [System.Speech.Recognition.Choices]::new([string[]] @(
        'open calculator', 'open notepad', 'open file explorer', 'open settings',
        'open YouTube', 'open the CORE YouTube channel', 'check system status', 'what can you do'
      ))
      $phrases = New-Object System.Speech.Recognition.GrammarBuilder
      $phrases.Culture = $voice.RecognizerInfo.Culture
      $phrases.Append($choices)
      $commands = [System.Speech.Recognition.Grammar]::new($phrases)
      $voice.LoadGrammar($commands)
      $voice.SetInputToDefaultAudioDevice()
      $voice.InitialSilenceTimeout = [TimeSpan]::FromSeconds(8)
      $voice.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(1100)
      $text = $voice.Recognize([TimeSpan]::FromSeconds(13))
      if ($null -ne $text) { [Console]::Write($text.Text) }
    } finally { $voice.Dispose() }
  `, '', AbortSignal.any([signal, AbortSignal.timeout(19_000)]));
}

export function speak(text: string, signal: AbortSignal) {
  if(process.platform!=='win32') {
    const mac=process.platform==='darwin';
    return new Promise<string>((resolve,reject)=>{
      const child=spawn(mac?'/usr/bin/say':'spd-say',mac?['-f','-']:['--wait','--',text.slice(0,1400)],
        {signal,stdio:[mac?'pipe':'ignore','ignore','ignore']});
      child.stdin?.on('error',()=>{});
      child.stdin?.end(text.slice(0,1400));
      child.once('error',reject);
      child.once('close',code=>code===0?resolve(''):reject(new Error('Speech playback is unavailable.')));
    });
  }
  return runSpeech(`
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Speech
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    try { $voice.Speak([Console]::In.ReadToEnd()) } finally { $voice.Dispose() }
  `, text.slice(0, 1400), AbortSignal.any([signal, AbortSignal.timeout(105_000)]));
}
