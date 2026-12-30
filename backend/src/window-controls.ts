import { join } from 'node:path';
import { processRun } from './datasets.js';

type WindowRecord={ handle:number; name:string };
type ButtonRecord={ id:string; name:string };
const shell=join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const sensitive=/\b(?:send|submit|buy|purchase|pay|order|delete|erase|remove|uninstall|reset|wipe|install|grant|allow|approve|authorize|share|upload|post|publish|unlock|sign in|password|checkout|confirm|accept|agree|ok|yes|continue)\b/i;
const script=`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root=[Windows.Automation.AutomationElement]::RootElement
$mode=$env:BURGER_UI_MODE
if ($mode -eq 'windows') {
  $items=@(foreach($item in $root.FindAll('Children',[Windows.Automation.Condition]::TrueCondition)) {
    try {
      $w=$item.Current
      if($w.NativeWindowHandle -and $w.Name -and !$w.IsOffscreen -and $w.ProcessId -ne [int]$env:BURGER_UI_PARENT) {
        @{handle=$w.NativeWindowHandle;name=$w.Name}
      }
    } catch {}
  })
  ConvertTo-Json -Compress -InputObject @($items | Select-Object -First 35)
  exit
}
$target=[Windows.Automation.AutomationElement]::FromHandle([IntPtr][int]$env:BURGER_UI_HANDLE)
if(!$target -or $target.Current.Name -ne $env:BURGER_UI_TITLE -or $target.Current.ProcessId -eq [int]$env:BURGER_UI_PARENT){
  throw 'Select the application window again.'
}
$predicate=New-Object Windows.Automation.PropertyCondition ([Windows.Automation.AutomationElement]::ControlTypeProperty),([Windows.Automation.ControlType]::Button)
$items=@(foreach($item in $target.FindAll('Descendants',$predicate)) {
  try {
    $p=$item.Current
    $pattern=$null
    if($p.Name -and !$p.IsOffscreen -and $p.IsEnabled -and !$p.IsPassword -and $item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){
      $id=$item.GetRuntimeId() -join ':'
      if($mode -eq 'press' -and $id -eq $env:BURGER_UI_BUTTON -and $p.Name -eq $env:BURGER_UI_LABEL){
        $pattern.Invoke()
        [Console]::Write('true')
        exit
      }
      if($mode -eq 'buttons') { @{id=$id;name=$p.Name} }
    }
  } catch {}
})
if($mode -eq 'press'){throw 'The button is no longer available.'}
ConvertTo-Json -Compress -InputObject @($items | Select-Object -First 60)
`;

export class WindowControls {
  #windows=new Map<number,string>();
  #buttons=new Map<string,string>();
  #active=0;

  async #run<T>(mode:string,params:Record<string,string>={},signal=AbortSignal.timeout(9000)):Promise<T> {
    if(process.platform!=='win32')throw new Error('Window controls are currently available on Windows.');
    let output='';
    const result=await processRun(shell,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{
      env:{...process.env,...params,BURGER_UI_MODE:mode,BURGER_UI_PARENT:String(process.ppid)},
      output:chunk=>{if(output.length<240000)output+=chunk;},signal:AbortSignal.any([signal,AbortSignal.timeout(9000)]),
    });
    if(result.code!==0)throw new Error('The window changed or did not expose this control. Refresh it and try again.');
    return JSON.parse(output);
  }

  async windows() {
    const items=await this.#run<WindowRecord[]>('windows');
    this.#windows=new Map(items.map(item=>[item.handle,item.name]));
    this.#buttons.clear();
    return items;
  }

  async buttons(handle:number) {
    const title=this.#windows.get(handle);
    if(!title)throw new Error('Select a window from the current window list.');
    const items=await this.#run<ButtonRecord[]>('buttons',{BURGER_UI_HANDLE:String(handle),BURGER_UI_TITLE:title});
    const allowed=items.filter(item=>!sensitive.test(item.name));
    this.#active=handle;
    this.#buttons=new Map(allowed.map(item=>[item.id,item.name]));
    return allowed;
  }

  async press(handle:number,id:string,signal:AbortSignal) {
    const title=this.#windows.get(handle);
    const label=this.#buttons.get(id);
    if(handle!==this.#active||!title||!label||sensitive.test(label))throw new Error('Choose a safe button from the current window.');
    this.#buttons.clear();
    await this.#run('press',{BURGER_UI_HANDLE:String(handle),BURGER_UI_TITLE:title,BURGER_UI_BUTTON:id,BURGER_UI_LABEL:label},signal);
    return label;
  }
}
