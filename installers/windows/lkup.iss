; LineKeeper Up — Windows installer (Inno Setup 6.4 or later). Plan 5.3, 4.3 items 9 and 10.
;
; Installs lkup.exe with the WinSW service wrapper (renamed lkup-service.exe) and its XML config
; into {autopf}\LineKeeper Up, restricts the data directory %ProgramData%\LineKeeper Up to SYSTEM
; and Administrators, registers and starts the Windows service "lkup", opens TCP 8420 in Windows
; Firewall, waits for the server's local CA and adds it to this PC's trusted roots (certutil), waits
; for the server to answer and shows the first admin invite on the Finish page, whose checkbox opens
; https://127.0.0.1:8420/sign-in?code=<invite> (the web app signs the browser in and lands on the
; dashboard, whose First steps say what is left: the password, the plant, people, a phone, a
; backup — each under Settings; there is no web wizard). An upgrade stops and re-registers the
; service and keeps the data directory; the
; uninstaller removes the service, the firewall rule and the CA from the trusted roots and keeps
; the data directory.
;
; With /DAssistantExe=<path to the exe> (contracts section 129, W5) the installer also carries the
; LineKeeper Up Assistant, the Tauri tray application: it goes to {app}\LineKeeper Up Assistant.exe,
; gets a Start menu entry beside the web link, and the Finish page's checkbox opens it, as the person
; who ran Setup, with --invite <first invite> (it pairs by itself) instead of opening the browser.
; Without the define the installer is the one described above. Upgrade and uninstall end a running
; Assistant first (it hides instead of closing, and its exe must not be in use); what it keeps for
; the signed-in person (%LOCALAPPDATA%\LineKeeper Up, its HKCU Run entry) is not touched.
;
; The Assistant's window is Microsoft Edge WebView2: part of Windows 11, usually but not always present
; on Windows 10. With /DWebView2Setup=<path to MicrosoftEdgeWebview2Setup.exe> (Microsoft's Evergreen
; bootstrapper) Setup installs the runtime when the PC has none; it downloads it, so that needs the
; internet. Where the runtime is still missing afterwards (no internet, or no bootstrapper built in)
; the Finish page opens the browser instead of an Assistant that could not show its window, and says so.
;
; Build (CI: .github/workflows/windows-installer.yml):
;   installers\out\windows\lkup.exe     the server binary, renamed from lkup-server-bun-windows-x64.exe
;   installers\out\windows\winsw.exe    WinSW 2.12.0 WinSW.NET461.exe, SHA-256 checked by the workflow
;   installers\out\windows\assistant.exe  the Assistant (apps/windows, tauri build --no-bundle), passed
;                                       with /DAssistantExe=<absolute path>; optional
;   ISCC.exe /DAppVersion=1.2.3 [/DAssistantExe=C:\...\assistant.exe] [/DWebView2Setup=C:\...\MicrosoftEdgeWebview2Setup.exe]
;     installers\windows\lkup.iss
; Output: installers\out\lkup-setup-<version>.exe. /DInputDir=<dir> takes the two inputs from
; elsewhere. Setup exit code 10 = installed, but the server did not answer within 90 s.

#if Ver < EncodeVer(6, 4, 0)
  #error Inno Setup 6.4 or later is required (x64compatible, ExecAndLogOutput, ExecAndCaptureOutput)
#endif

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef InputDir
  #define InputDir "..\out\windows"
#endif
#define AppName "LineKeeper Up"
; The Assistant (tray application, apps/windows): only built in when AssistantExe is defined.
#define AssistantName "LineKeeper Up Assistant"
#define AssistantFileName "LineKeeper Up Assistant.exe"
#define AppPublisher "LineKeeper"
#define AppUrl "https://github.com/zritel17/linekeeper-up"
#define ServiceId "lkup"
#define ServiceExeName "lkup-service.exe"
#define ServiceXmlName "lkup-service.xml"
#define Port "8420"
#define FirewallRule "LineKeeper Up"
#define LocalUrl "https://127.0.0.1:8420/"
; The Evergreen WebView2 Runtime's id in Microsoft's EdgeUpdate registry (the same on every PC).
#define WebView2ClientKey "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
#define WebView2SetupName "MicrosoftEdgeWebview2Setup.exe"

[Setup]
; Fixed forever: upgrades find the previous installation by this id.
AppId={{ABF4314A-1402-4B64-A6FE-5F707787DF22}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppUrl}
AppSupportURL={#AppUrl}
DefaultDirName={autopf}\{#AppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
OutputDir=..\out
OutputBaseFilename=lkup-setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
; lkup.exe is an x64 binary: x64 Windows, and Arm64 Windows 11 through its x64 emulation.
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
PrivilegesRequired=admin
WizardStyle=modern
ShowLanguageDialog=auto
SetupIconFile=lkup.ico
UninstallDisplayIcon={app}\lkup.ico
UninstallDisplayName={#AppName}
SetupLogging=yes
UninstallLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "spanish"; MessagesFile: "compiler:Languages\Spanish.isl"

[Messages]
english.ReadyLabel2a=Setup will install LineKeeper Up as a Windows service that starts with Windows, allow incoming connections on TCP port {#Port} in Windows Firewall so phones and other computers can connect, and add the server's own certificate authority to this PC's trusted roots so browsers on this PC open it without a warning. Your data is kept in C:\ProgramData\LineKeeper Up.%n%nClick Install to continue.
english.ReadyLabel2b=Setup will install LineKeeper Up as a Windows service that starts with Windows, allow incoming connections on TCP port {#Port} in Windows Firewall so phones and other computers can connect, and add the server's own certificate authority to this PC's trusted roots so browsers on this PC open it without a warning. Your data is kept in C:\ProgramData\LineKeeper Up.%n%nClick Install to continue.
spanish.ReadyLabel2a=El instalador instalará LineKeeper Up como un servicio de Windows que se inicia con Windows, permitirá conexiones entrantes en el puerto TCP {#Port} en el Firewall de Windows para que los teléfonos y otros equipos puedan conectarse, y agregará la autoridad de certificación propia del servidor a las raíces de confianza de este equipo para que los navegadores de este equipo lo abran sin advertencias. Sus datos se guardan en C:\ProgramData\LineKeeper Up.%n%nHaga clic en Instalar para continuar.
spanish.ReadyLabel2b=El instalador instalará LineKeeper Up como un servicio de Windows que se inicia con Windows, permitirá conexiones entrantes en el puerto TCP {#Port} en el Firewall de Windows para que los teléfonos y otros equipos puedan conectarse, y agregará la autoridad de certificación propia del servidor a las raíces de confianza de este equipo para que los navegadores de este equipo lo abran sin advertencias. Sus datos se guardan en C:\ProgramData\LineKeeper Up.%n%nHaga clic en Instalar para continuar.

[CustomMessages]
english.OpenInBrowser=Open LineKeeper Up in the browser
english.OpenAssistant=Open the LineKeeper Up Assistant
english.StatusDataDir=Preparing the data folder...
english.StatusService=Installing the LineKeeper Up service...
english.StatusFirewall=Allowing TCP port {#Port} in Windows Firewall...
english.StatusStart=Starting the LineKeeper Up service...
english.StatusTrust=Trusting the server's certificate on this PC...
english.StatusWebView2=Installing Microsoft Edge WebView2 Runtime for the LineKeeper Up Assistant...
english.NoWebView2=The LineKeeper Up Assistant was not opened: it needs Microsoft Edge WebView2 Runtime, which this PC does not have and Setup could not download. LineKeeper Up itself works in the browser. To use the Assistant, install WebView2 Runtime from microsoft.com (or connect this PC to the internet and run Setup again), then open the Assistant from the Start menu.
english.StatusWait=Waiting for the server to answer...
english.StopFailed=The LineKeeper Up service could not be stopped. Close LineKeeper Up in Services (services.msc) or restart Windows, then run Setup again.
english.ServerDidNotAnswer=LineKeeper Up was installed, but the server did not answer within 90 seconds. The service keeps trying to start. Logs: %1
english.FinishedInvite=LineKeeper Up is installed and running as a Windows service. It starts by itself with Windows.%n%nYour first administrator invite code: %1%n%nLeave the box below checked and click Finish: the browser opens LineKeeper Up, signs you in with this code and shows your first steps (your name, email and password under Settings > Security, then the plant, people, phones and a backup). The code is kept in %2 until it is used.%n%nLater, open LineKeeper Up from the Start menu or at %3
english.FinishedNoInvite=LineKeeper Up is installed and running as a Windows service. It starts by itself with Windows.%n%nOpen LineKeeper Up from the Start menu or at %1 and sign in with your email and password.
english.FinishedInviteAssistant=LineKeeper Up is installed and running as a Windows service. It starts by itself with Windows.%n%nYour first administrator invite code: %1%n%nLeave the box below checked and click Finish: the LineKeeper Up Assistant opens, signs in with this code by itself and walks you through the setup (your email and password, the plant, people, a phone and a backup). The code is kept in %2 until it is used.%n%nLater, open the LineKeeper Up Assistant from the Start menu, or LineKeeper Up in the browser at %3
english.FinishedNoInviteAssistant=LineKeeper Up is installed and running as a Windows service. It starts by itself with Windows.%n%nLeave the box below checked to open the LineKeeper Up Assistant; it asks for an invite code from an administrator. Or open LineKeeper Up from the Start menu or at %1 and sign in with your email and password.
english.FinishedNoServer=LineKeeper Up is installed as a Windows service, but the server did not answer yet. Wait a minute, then open LineKeeper Up from the Start menu or at %1.%n%nIf it still does not open, the logs are in %2
english.DataKept=Your LineKeeper Up data (database, keys, backups, logs) was kept in %1. Installing LineKeeper Up again uses it. Delete that folder yourself if you no longer need it.
spanish.OpenInBrowser=Abrir LineKeeper Up en el navegador
spanish.OpenAssistant=Abrir LineKeeper Up Assistant
spanish.StatusDataDir=Preparando la carpeta de datos...
spanish.StatusService=Instalando el servicio LineKeeper Up...
spanish.StatusFirewall=Permitiendo el puerto TCP {#Port} en el Firewall de Windows...
spanish.StatusStart=Iniciando el servicio LineKeeper Up...
spanish.StatusTrust=Confiando en el certificado del servidor en este equipo...
spanish.StatusWebView2=Instalando Microsoft Edge WebView2 Runtime para LineKeeper Up Assistant...
spanish.NoWebView2=LineKeeper Up Assistant no se abrió: necesita Microsoft Edge WebView2 Runtime, que este equipo no tiene y el instalador no pudo descargar. LineKeeper Up funciona en el navegador. Para usar el Assistant, instale WebView2 Runtime desde microsoft.com (o conecte este equipo a internet y vuelva a ejecutar el instalador) y abra el Assistant desde el menú Inicio.
spanish.StatusWait=Esperando la respuesta del servidor...
spanish.StopFailed=No se pudo detener el servicio LineKeeper Up. Deténgalo en Servicios (services.msc) o reinicie Windows y vuelva a ejecutar el instalador.
spanish.ServerDidNotAnswer=LineKeeper Up se instaló, pero el servidor no respondió en 90 segundos. El servicio sigue intentando iniciarse. Registros: %1
spanish.FinishedInvite=LineKeeper Up está instalado y funciona como servicio de Windows. Se inicia solo con Windows.%n%nSu primer código de invitación de administrador: %1%n%nDeje marcada la casilla de abajo y haga clic en Finalizar: el navegador abre LineKeeper Up, inicia sesión con este código y muestra sus primeros pasos (su nombre, correo y contraseña en Settings > Security, luego la planta, las personas, los teléfonos y una copia de seguridad). El código se guarda en %2 hasta que se use.%n%nMás adelante, abra LineKeeper Up desde el menú Inicio o en %3
spanish.FinishedNoInvite=LineKeeper Up está instalado y funciona como servicio de Windows. Se inicia solo con Windows.%n%nAbra LineKeeper Up desde el menú Inicio o en %1 e inicie sesión con su correo y contraseña.
spanish.FinishedInviteAssistant=LineKeeper Up está instalado y funciona como servicio de Windows. Se inicia solo con Windows.%n%nSu primer código de invitación de administrador: %1%n%nDeje marcada la casilla de abajo y haga clic en Finalizar: se abre LineKeeper Up Assistant, inicia sesión por sí solo con este código y le guía en la configuración (su correo y contraseña, la planta, las personas, un teléfono y una copia de seguridad). El código se guarda en %2 hasta que se use.%n%nMás adelante, abra LineKeeper Up Assistant desde el menú Inicio, o LineKeeper Up en el navegador en %3
spanish.FinishedNoInviteAssistant=LineKeeper Up está instalado y funciona como servicio de Windows. Se inicia solo con Windows.%n%nDeje marcada la casilla de abajo para abrir LineKeeper Up Assistant; pedirá un código de invitación a un administrador. También puede abrir LineKeeper Up desde el menú Inicio o en %1 e iniciar sesión con su correo y contraseña.
spanish.FinishedNoServer=LineKeeper Up está instalado como servicio de Windows, pero el servidor todavía no respondió. Espere un minuto y abra LineKeeper Up desde el menú Inicio o en %1.%n%nSi sigue sin abrir, los registros están en %2
spanish.DataKept=Sus datos de LineKeeper Up (base de datos, claves, copias de seguridad, registros) se conservaron en %1. Si vuelve a instalar LineKeeper Up, se usarán. Elimine esa carpeta usted mismo si ya no la necesita.

[Files]
Source: "{#InputDir}\lkup.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#InputDir}\winsw.exe"; DestDir: "{app}"; DestName: "{#ServiceExeName}"; Flags: ignoreversion
Source: "{#ServiceXmlName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "lkup.ico"; DestDir: "{app}"; Flags: ignoreversion
; WinSW is MIT-licensed; its notice travels with the copy we ship.
Source: "winsw-LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
#ifdef AssistantExe
; The tray application (apps/windows, contracts section 129); built in only when the workflow passes it.
Source: "{#AssistantExe}"; DestDir: "{app}"; DestName: "{#AssistantFileName}"; Flags: ignoreversion
#ifdef WebView2Setup
; Microsoft's bootstrapper, run from Setup's temporary folder only when this PC has no WebView2 Runtime.
Source: "{#WebView2Setup}"; DestDir: "{tmp}"; DestName: "{#WebView2SetupName}"; Flags: ignoreversion
#endif
#endif

[Dirs]
; The server creates lkup.db, the keys and the certificates here on its first start (plan 5.3).
; Never removed by the uninstaller; the ACL is set in [Code] before the service starts.
Name: "{commonappdata}\{#AppName}"; Flags: uninsneveruninstall
Name: "{commonappdata}\{#AppName}\logs"; Flags: uninsneveruninstall

[INI]
; A Start menu entry that opens the web app on this PC.
Filename: "{app}\{#AppName}.url"; Section: "InternetShortcut"; Key: "URL"; String: "{#LocalUrl}"
Filename: "{app}\{#AppName}.url"; Section: "InternetShortcut"; Key: "IconFile"; String: "{app}\lkup.ico"
Filename: "{app}\{#AppName}.url"; Section: "InternetShortcut"; Key: "IconIndex"; String: "0"

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppName}.url"; IconFilename: "{app}\lkup.ico"
#ifdef AssistantExe
; Beside the web link; the exe carries its own icon.
Name: "{autoprograms}\{#AssistantName}"; Filename: "{app}\{#AssistantFileName}"
#endif

[UninstallDelete]
Type: files; Name: "{app}\{#AppName}.url"

[Run]
; Post-install only: every install step runs in CurStepChanged(ssPostInstall) below, with its
; output in the setup log. Skipped in silent installs.
#ifdef AssistantExe
; The Assistant replaces the browser option: it starts as the person who ran Setup (not as the
; elevated administrator), pairs with the first invite by itself, and then walks through the setup.
Filename: "{app}\{#AssistantFileName}"; Parameters: "{code:AssistantParams}"; Description: "{cm:OpenAssistant}"; Flags: postinstall nowait skipifsilent runasoriginaluser; Check: AssistantUsable
; No WebView2 Runtime on this PC: the Assistant could not show its window, so the browser opens instead.
Filename: "{code:BrowserUrl}"; Description: "{cm:OpenInBrowser}"; Flags: postinstall shellexec nowait skipifsilent; Check: not AssistantUsable
#else
Filename: "{code:BrowserUrl}"; Description: "{cm:OpenInBrowser}"; Flags: postinstall shellexec nowait skipifsilent
#endif

[Code]
const
  // sc.exe exits with ERROR_SERVICE_DOES_NOT_EXIST when there is no such service.
  ErrorServiceDoesNotExist = 1060;
  CaWaitSeconds = 60;
  ServerWaitSeconds = 90;
  ExitServerDidNotAnswer = 10;

var
  ServiceInstalled: Boolean;
  CaTrusted: Boolean;
  ServerAnswered: Boolean;
  FirstInvite: String;
  WebView2Present: Boolean;

function DataDir(): String;
begin
  Result := ExpandConstant('{commonappdata}\{#AppName}');
end;

function LogDir(): String;
begin
  Result := DataDir() + '\logs';
end;

// Setup is a 32-bit process; {sysnative} reaches the 64-bit System32 tools.
function SysTool(const Name: String): String;
begin
  Result := ExpandConstant('{sysnative}\') + Name;
end;

function ServiceWrapper(): String;
begin
  Result := ExpandConstant('{app}\{#ServiceExeName}');
end;

// Runs a console tool hidden and waits; the command line, its output and its exit code go to the
// setup (or uninstall) log. Returns the exit code, or -1 when the tool could not be started.
function RunTool(const Filename, Params: String): Integer;
var
  ResultCode: Integer;
begin
  Log('> ' + Filename + ' ' + Params);
  try
    if ExecAndLogOutput(Filename, Params, '', SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode, nil) then
      Log('exit code ' + IntToStr(ResultCode))
    else
    begin
      Log('could not start: ' + SysErrorMessage(ResultCode));
      ResultCode := -1;
    end;
  except
    Log('could not start: ' + GetExceptionMessage);
    ResultCode := -1;
  end;
  Result := ResultCode;
end;

// The state word of "sc query lkup" (RUNNING, STOPPED, START_PENDING, STOP_PENDING, ...), or ''
// when the service does not exist.
function ServiceState(): String;
var
  ResultCode, I: Integer;
  Output: TExecOutput;
  Line: String;
begin
  Result := '';
  try
    if not ExecAndCaptureOutput(SysTool('sc.exe'), 'query {#ServiceId}', '', SW_SHOWNORMAL, ewWaitUntilTerminated, ResultCode, Output) then
    begin
      Result := 'UNKNOWN';
      Exit;
    end;
  except
    Log('sc query failed: ' + GetExceptionMessage);
    Result := 'UNKNOWN';
    Exit;
  end;
  if ResultCode = ErrorServiceDoesNotExist then
    Exit;
  Result := 'UNKNOWN';
  for I := 0 to GetArrayLength(Output.StdOut) - 1 do
  begin
    Line := Uppercase(Output.StdOut[I]);
    if Pos('START_PENDING', Line) > 0 then Result := 'START_PENDING'
    else if Pos('STOP_PENDING', Line) > 0 then Result := 'STOP_PENDING'
    else if Pos(' RUNNING', Line) > 0 then Result := 'RUNNING'
    else if Pos(' STOPPED', Line) > 0 then Result := 'STOPPED';
  end;
end;

function StopService(): Boolean;
var
  I: Integer;
  State: String;
begin
  State := ServiceState();
  if (State = '') or (State = 'STOPPED') then
  begin
    Result := True;
    Exit;
  end;
  RunTool(SysTool('sc.exe'), 'stop {#ServiceId}');
  // WinSW sends Ctrl+C and kills the server after its 20 s stop timeout.
  for I := 1 to 60 do
  begin
    State := ServiceState();
    if (State = '') or (State = 'STOPPED') then
    begin
      Log('service stopped');
      Result := True;
      Exit;
    end;
    Sleep(1000);
  end;
  Log('the service did not stop within 60 s (state ' + State + ')');
  Result := False;
end;

// Stops the service and unregisters it; waits until Windows has really removed it.
function RemoveService(): Boolean;
var
  I: Integer;
begin
  Result := True;
  if ServiceState() = '' then
    Exit;
  if not StopService() then
  begin
    Result := False;
    Exit;
  end;
  if FileExists(ServiceWrapper()) then
    RunTool(ServiceWrapper(), 'uninstall')
  else
    RunTool(SysTool('sc.exe'), 'delete {#ServiceId}');
  for I := 1 to 30 do
  begin
    if ServiceState() = '' then
    begin
      Log('service removed');
      Exit;
    end;
    Sleep(1000);
  end;
  Log('the service is still registered 30 s after uninstall (marked for deletion)');
  Result := False;
end;

// SYSTEM and Administrators only: the folder holds the key of the CA this PC trusts, the instance
// key, the database and the first invite. New files inherit this ACL.
procedure RestrictDataDir();
begin
  RunTool(SysTool('icacls.exe'), AddQuotes(DataDir()) + ' /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F');
end;

procedure OpenFirewall();
begin
  // Delete first so an upgrade never leaves two rules with the same name.
  RunTool(SysTool('netsh.exe'), 'advfirewall firewall delete rule name="{#FirewallRule}"');
  RunTool(SysTool('netsh.exe'), 'advfirewall firewall add rule name="{#FirewallRule}" dir=in action=allow protocol=TCP localport={#Port} profile=any');
end;

procedure CloseFirewall();
begin
  RunTool(SysTool('netsh.exe'), 'advfirewall firewall delete rule name="{#FirewallRule}"');
end;

function WaitForFile(const Path: String; Seconds: Integer): Boolean;
var
  I: Integer;
begin
  for I := 1 to Seconds do
  begin
    if FileExists(Path) then
    begin
      Result := True;
      Exit;
    end;
    Sleep(1000);
  end;
  Result := FileExists(Path);
end;

// The server writes ca.crt on its first start; certutil adds it to LocalMachine\Root, which Edge
// and Chrome read (Firefox: see docs/INSTALL.md).
procedure TrustCa();
var
  CaPath: String;
begin
  CaPath := DataDir() + '\ca.crt';
  if not WaitForFile(CaPath, CaWaitSeconds) then
  begin
    Log('ca.crt did not appear within ' + IntToStr(CaWaitSeconds) + ' s; trust it later from the /trust page');
    Exit;
  end;
  CaTrusted := RunTool(SysTool('certutil.exe'), '-f -addstore Root ' + AddQuotes(CaPath)) = 0;
end;

// Removes this server's CA (by the thumbprint of ca.crt) from LocalMachine\Root. Plain .NET, not
// the Cert: drive, which is missing when powershell.exe inherits PowerShell 7's PSModulePath.
procedure UntrustCa();
var
  CaPath: String;
begin
  CaPath := DataDir() + '\ca.crt';
  if not FileExists(CaPath) then
    Exit;
  RunTool(SysTool('WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' +
    '$ca = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(''' + CaPath + '''); ' +
    '$store = New-Object System.Security.Cryptography.X509Certificates.X509Store(''Root'', ''LocalMachine''); ' +
    '$store.Open(''ReadWrite''); ' +
    'foreach ($c in @($store.Certificates.Find(''FindByThumbprint'', $ca.Thumbprint, $false))) ' +
    '{ Write-Output (''removing '' + $c.Subject); $store.Remove($c) }; ' +
    '$store.Close()"');
end;

// GET /api/health answers (TLS verification off: this only asks whether the server is up).
// curl.exe is part of Windows 10 1803 and later.
function ServerAnswers(): Boolean;
var
  ResultCode: Integer;
begin
  Result := Exec(SysTool('curl.exe'), '--silent --insecure --fail --max-time 3 --output NUL {#LocalUrl}api/health', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

procedure WaitForServer();
var
  I: Integer;
begin
  if not FileExists(SysTool('curl.exe')) then
  begin
    // No curl.exe (Windows 10 before 1803): the server writes first-invite.txt or answers soon
    // after ca.crt; give it a few seconds and carry on.
    Log('curl.exe not found; not waiting for /api/health');
    Sleep(5000);
    ServerAnswered := True;
    Exit;
  end;
  for I := 1 to ServerWaitSeconds do
  begin
    if ServerAnswers() then
    begin
      ServerAnswered := True;
      Log('the server answers /api/health (after ' + IntToStr(I) + ' s)');
      Exit;
    end;
    Sleep(1000);
  end;
  Log('the server did not answer /api/health within ' + IntToStr(ServerWaitSeconds) + ' s');
end;

// An invite code is 8 base32 characters (A-Z, 2-7), written as XXXX-XXXX.
function IsInviteCode(const S: String): Boolean;
var
  I, Letters: Integer;
  C: Char;
begin
  Result := False;
  Letters := 0;
  for I := 1 to Length(S) do
  begin
    C := S[I];
    if ((C >= 'A') and (C <= 'Z')) or ((C >= '2') and (C <= '7')) then
      Letters := Letters + 1
    else if (C <> '-') or (I <> 5) then
      Exit;
  end;
  Result := Letters = 8;
end;

// first-invite.txt exists until the first admin invite is used (apps/server/README.md).
procedure ReadFirstInvite();
var
  Path: String;
  Raw: AnsiString;
  Code: String;
begin
  FirstInvite := '';
  Path := DataDir() + '\first-invite.txt';
  if not FileExists(Path) then
  begin
    Log('no first-invite.txt: the first invite was used (or this is not the first install)');
    Exit;
  end;
  if not LoadStringFromFile(Path, Raw) then
  begin
    Log('first-invite.txt could not be read');
    Exit;
  end;
  Code := Uppercase(Trim(String(Raw)));
  if IsInviteCode(Code) then
  begin
    FirstInvite := Code;
    // The code itself is a secret; the log only says that it was found.
    Log('first invite found in first-invite.txt');
  end
  else
    Log('first-invite.txt does not hold an invite code');
end;

function BrowserUrl(Param: String): String;
begin
  if FirstInvite <> '' then
    Result := '{#LocalUrl}sign-in?code=' + FirstInvite
  else
    Result := '{#LocalUrl}';
end;

// Whether this installer carries the LineKeeper Up Assistant (built with /DAssistantExe).
function HasAssistant(): Boolean;
begin
#ifdef AssistantExe
  Result := True;
#else
  Result := False;
#endif
end;

// The Finish page's command line for the Assistant: the first invite when there is one (the app
// pairs with it by itself), nothing otherwise (it shows its own invite field).
function AssistantParams(Param: String): String;
begin
  if FirstInvite <> '' then
    Result := '--invite ' + FirstInvite
  else
    Result := '';
end;

// Ends a running Assistant: it hides instead of closing and its exe must not be in use while the
// files are replaced or removed. Nothing is lost: its pin, session and settings are kept per person
// in %LOCALAPPDATA%\LineKeeper Up, and the next start picks them up. taskkill exits 128 when none runs.
procedure StopAssistant();
begin
  if HasAssistant() then
    RunTool(SysTool('taskkill.exe'), '/F /IM "{#AssistantFileName}"');
end;

procedure SetStatus(const MessageName: String); forward;

// The installed WebView2 Runtime's version, or '' when this PC has none. Microsoft's documented check:
// the `pv` value of the runtime's EdgeUpdate client key, per machine (the 32-bit registry view, which
// is where it lives on 64-bit Windows) or per user; missing, empty and 0.0.0.0 all mean "not installed".
function WebView2Version(): String;
var
  Version: String;
begin
  Result := '';
  if RegQueryStringValue(HKLM32, '{#WebView2ClientKey}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0') then
    Result := Version
  else if RegQueryStringValue(HKCU, '{#WebView2ClientKey}', 'pv', Version) and (Version <> '') and (Version <> '0.0.0.0') then
    Result := Version;
end;

// Makes sure the Assistant has the WebView2 Runtime its window is drawn with: nothing to do where it
// is installed (every Windows 11, most Windows 10); otherwise runs Microsoft's bootstrapper, when this
// installer carries it. A failure is not an error of Setup: the Finish page opens the browser instead.
procedure EnsureWebView2();
var
  Bootstrapper: String;
begin
  WebView2Present := False;
  if not HasAssistant() then
    Exit;
  if WebView2Version() <> '' then
  begin
    Log('WebView2 Runtime ' + WebView2Version() + ' is installed');
    WebView2Present := True;
    Exit;
  end;
  Bootstrapper := ExpandConstant('{tmp}\{#WebView2SetupName}');
  if not FileExists(Bootstrapper) then
  begin
    Log('no WebView2 Runtime on this PC and this installer carries no bootstrapper');
    Exit;
  end;
  Log('no WebView2 Runtime on this PC; installing it with Microsoft''s bootstrapper');
  SetStatus('StatusWebView2');
  RunTool(Bootstrapper, '/silent /install');
  WebView2Present := WebView2Version() <> '';
  if WebView2Present then
    Log('WebView2 Runtime ' + WebView2Version() + ' was installed')
  else
    Log('the WebView2 Runtime could not be installed; the Finish page opens the browser instead of the Assistant');
end;

// Whether the Finish page can open the Assistant: it is in this installer and its WebView2 is there.
function AssistantUsable(): Boolean;
begin
  Result := HasAssistant() and WebView2Present;
end;

procedure SetStatus(const MessageName: String);
begin
  WizardForm.StatusLabel.Caption := CustomMessage(MessageName);
  WizardForm.FilenameLabel.Caption := '';
  Log(CustomMessage(MessageName));
end;

// An upgrade: stop and unregister the running service so lkup.exe can be replaced and the service
// is registered again from the new lkup-service.xml.
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  StopAssistant();
  if ServiceState() <> '' then
  begin
    Log('an existing LineKeeper Up service was found; stopping and unregistering it');
    if not RemoveService() then
      Result := CustomMessage('StopFailed');
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep <> ssPostInstall then
    Exit;

  SetStatus('StatusDataDir');
  RestrictDataDir();

  SetStatus('StatusService');
  RunTool(ServiceWrapper(), 'install');
  ServiceInstalled := ServiceState() <> '';

  SetStatus('StatusFirewall');
  OpenFirewall();

  if ServiceInstalled then
  begin
    SetStatus('StatusStart');
    RunTool(ServiceWrapper(), 'start');
    SetStatus('StatusTrust');
    TrustCa();
    SetStatus('StatusWait');
    WaitForServer();
  end
  else
    Log('the service was not installed');

  EnsureWebView2();
  ReadFirstInvite();
  if AssistantUsable() then
  begin
    if FirstInvite <> '' then
      Log('Finish page runs: {#AssistantFileName} --invite <first invite>')
    else
      Log('Finish page runs: {#AssistantFileName}');
  end
  else if FirstInvite <> '' then
    Log('browser address: {#LocalUrl}sign-in?code=<first invite>')
  else
    Log('browser address: {#LocalUrl}');
  Log('LineKeeper Up install result: service installed=' + IntToStr(Ord(ServiceInstalled)) +
    ', CA trusted=' + IntToStr(Ord(CaTrusted)) + ', server answered=' + IntToStr(Ord(ServerAnswered)) +
    ', first invite=' + IntToStr(Ord(FirstInvite <> '')) + ', assistant usable=' + IntToStr(Ord(AssistantUsable())));

  if not ServerAnswered and not WizardSilent() then
    MsgBox(FmtMessage(CustomMessage('ServerDidNotAnswer'), [LogDir()]), mbError, MB_OK);
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Text: String;
  Delta: Integer;
begin
  if CurPageID <> wpFinished then
    Exit;
  if not ServerAnswered then
    Text := FmtMessage(CustomMessage('FinishedNoServer'), ['{#LocalUrl}', LogDir()])
  else if FirstInvite <> '' then
  begin
    if AssistantUsable() then
      Text := FmtMessage(CustomMessage('FinishedInviteAssistant'), [FirstInvite, DataDir() + '\first-invite.txt', '{#LocalUrl}'])
    else
      Text := FmtMessage(CustomMessage('FinishedInvite'), [FirstInvite, DataDir() + '\first-invite.txt', '{#LocalUrl}']);
  end
  else if AssistantUsable() then
    Text := FmtMessage(CustomMessage('FinishedNoInviteAssistant'), ['{#LocalUrl}'])
  else
    Text := FmtMessage(CustomMessage('FinishedNoInvite'), ['{#LocalUrl}']);
  if HasAssistant() and not AssistantUsable() then
    Text := Text + #13#10 + #13#10 + CustomMessage('NoWebView2');
  WizardForm.FinishedLabel.Caption := Text + #13#10;
  // Move the "Open ..." check box below the longer text.
  Delta := WizardForm.AdjustLabelHeight(WizardForm.FinishedLabel);
  WizardForm.IncTopDecHeight(WizardForm.RunList, Delta);
end;

function GetCustomSetupExitCode(): Integer;
begin
  if ServerAnswered then
    Result := 0
  else
    Result := ExitServerDidNotAnswer;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
  begin
    // Before the files go: neither the Assistant nor the service may hold its exe open.
    StopAssistant();
    if not RemoveService() then
      Log('the service could not be removed; Windows removes it at the next restart');
    CloseFirewall();
    UntrustCa();
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    Log('data directory kept: ' + DataDir());
    if not UninstallSilent() then
      MsgBox(FmtMessage(CustomMessage('DataKept'), [DataDir()]), mbInformation, MB_OK);
  end;
end;
