; NOLGIA for Adobe: the Windows installer (Inno Setup 6).
;
; A double-click install of the signed .zxp, for people who should never have to
; paste a command. It needs no administrator rights. It asks the person to close
; Premiere Pro, After Effects and Illustrator, installs the .zxp with Adobe's own
; installer (UPIA, part of the Creative Cloud app) when it is there, and otherwise
; unpacks it into the person's own CEP extensions folder, where a signed extension
; loads without any debug setting.
;
; Build (installer/README.md): ISCC /DAppVersion=0.3.1 /DZxp=C:\path\nolgia-adobe-0.3.1.zxp /Odist installer\windows\nolgia-adobe.iss

#ifndef AppVersion
  #error Pass /DAppVersion=<the .zxp's ExtensionBundleVersion>
#endif
#ifndef Zxp
  #error Pass /DZxp=<path to the signed nolgia-adobe-<version>.zxp>
#endif

[Setup]
AppId={{9B1C7E52-3F4A-4D7B-8E61-2A5C0D9F4E17}
AppName=NOLGIA for Adobe
AppVersion={#AppVersion}
AppVerName=NOLGIA for Adobe {#AppVersion}
AppPublisher=NOLGIA
AppPublisherURL=https://nolgia.ai
AppSupportURL=https://nolgia.ai/plugins/premiere
VersionInfoVersion={#AppVersion}
VersionInfoProductName=NOLGIA for Adobe
VersionInfoDescription=NOLGIA for Adobe Setup
DefaultDirName={localappdata}\Programs\NOLGIA for Adobe
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputBaseFilename=NOLGIA-for-Adobe-{#AppVersion}-Setup
SetupIconFile=nolgia.ico
UninstallDisplayIcon={app}\nolgia.ico
UninstallDisplayName=NOLGIA for Adobe
WizardStyle=modern
WizardImageFile=wizard-image.bmp,wizard-image-2x.bmp
WizardSmallImageFile=wizard-small.bmp,wizard-small-2x.bmp
Compression=lzma2
SolidCompression=yes
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel1=Install NOLGIA for Adobe
WelcomeLabel2=This adds NOLGIA {#AppVersion} to Premiere Pro, After Effects and Illustrator (version 2025 or later).%n%nClose those apps before you continue.
FinishedHeadingLabel=NOLGIA is installed
FinishedLabelNoIcons=Open Premiere Pro, After Effects or Illustrator and choose Window > Extensions > NOLGIA, then click Sign in.
FinishedLabel=Open Premiere Pro, After Effects or Illustrator and choose Window > Extensions > NOLGIA, then click Sign in.

[Files]
Source: "{#Zxp}"; DestDir: "{tmp}"; DestName: "nolgia-adobe.zxp"; Flags: deleteafterinstall
Source: "nolgia.ico"; DestDir: "{app}"

[Run]
Filename: "https://nolgia.ai/plugins/premiere"; Description: "Open the NOLGIA for Premiere Pro page"; Flags: postinstall shellexec skipifsilent unchecked

[Code]
const
  ExtensionFolder = 'NOLGIA';

var
  InstalledHow: String;

function UpiaPath(): String;
var
  Common: String;
begin
  { Adobe's installer always sits in the 64-bit Common Files folder }
  Common := GetEnv('CommonProgramW6432');
  if Common = '' then
    Common := ExpandConstant('{commoncf}');
  Result := Common + '\Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe';
end;

function UserExtensionDir(): String;
begin
  Result := ExpandConstant('{userappdata}\Adobe\CEP\extensions\') + ExtensionFolder;
end;

{ The names of the Adobe apps that are open, as "Premiere Pro and After Effects", or '' }
function OpenAdobeApps(): String;
var
  Locator, Service, Items: Variant;
  I: Integer;
  Name, Shown: String;
begin
  Result := '';
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Service := Locator.ConnectServer('.', 'root\CIMV2');
    Items := Service.ExecQuery('SELECT Name FROM Win32_Process WHERE Name = ''Adobe Premiere Pro.exe'' OR Name = ''AfterFX.exe'' OR Name = ''Illustrator.exe''');
    for I := 0 to Items.Count - 1 do
    begin
      Name := Items.ItemIndex(I).Name;   { a Variant: take it as a string first }
      Name := Lowercase(Name);
      if Name = 'adobe premiere pro.exe' then Shown := 'Premiere Pro'
      else if Name = 'afterfx.exe' then Shown := 'After Effects'
      else Shown := 'Illustrator';
      if Pos(Shown, Result) = 0 then
      begin
        if Result = '' then Result := Shown
        else Result := Result + ' and ' + Shown;
      end;
    end;
  except
    Log('Could not list the open apps: ' + GetExceptionMessage);
    Result := '';
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Open: String;
begin
  Result := '';
  Open := OpenAdobeApps();
  while Open <> '' do
  begin
    if WizardSilent then
    begin
      Result := 'Close ' + Open + ', then run the installer again.';
      exit;
    end;
    if MsgBox('Close ' + Open + ' first, then click OK.' + #13#10#13#10 +
              'An app that stays open does not show NOLGIA until you open it again.',
              mbInformation, MB_OKCANCEL) = IDCANCEL then
    begin
      Result := 'Close ' + Open + ', then run the installer again.';
      exit;
    end;
    Open := OpenAdobeApps();
  end;
end;

{ Run a command through cmd.exe, put what it printed in the setup log, and say whether it exited 0 }
function RunLogged(const What, Command: String): Boolean;
var
  OutFile, Bat: String;
  Code: Integer;
  Printed: AnsiString;
begin
  OutFile := ExpandConstant('{tmp}\unpack-output.txt');
  Bat := ExpandConstant('{tmp}\unpack.cmd');
  SaveStringToFile(Bat, '@echo off' + #13#10 + Command + ' > "' + OutFile + '" 2>&1' + #13#10 + 'exit /b %ERRORLEVEL%' + #13#10, False);
  Result := Exec(ExpandConstant('{cmd}'), '/c "' + Bat + '"', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
  if not Result then
    Log(What + ' exited ' + IntToStr(Code));
  if LoadStringFromFile(OutFile, Printed) and (Printed <> '') then
    Log(What + ' printed: ' + String(Printed));
end;

function Unpacked(const Dest: String): Boolean;
begin
  Result := FileExists(Dest + '\CSXS\manifest.xml') and FileExists(Dest + '\META-INF\signatures.xml');
end;

{ Unpack the .zxp (a zip) into the person's own CEP extensions folder: with
  Windows' own tar.exe, and with PowerShell when that is missing or fails }
function UnpackForThisUser(const Zxp: String): Boolean;
var
  Dest, Zip, Tar: String;
begin
  Dest := UserExtensionDir();
  DelTree(Dest, True, True, True);
  ForceDirectories(Dest);
  Tar := ExpandConstant('{sys}\tar.exe');
  if FileExists(Tar) and RunLogged('tar.exe', '"' + Tar + '" -xf "' + Zxp + '" -C "' + Dest + '"') and Unpacked(Dest) then
  begin
    Log('Unpacked into ' + Dest + ' with tar.exe');
    Result := True;
    exit;
  end;
  Zip := ExpandConstant('{tmp}\nolgia-adobe.zip');
  if FileCopy(Zxp, Zip, False) then
  begin
    DelTree(Dest, True, True, True);
    ForceDirectories(Dest);
    RunLogged('PowerShell', 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$ErrorActionPreference=''Stop''; ' +
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[System.IO.Compression.ZipFile]::ExtractToDirectory(''' + Zip + ''', ''' + Dest + ''')"');
  end;
  Result := Unpacked(Dest);
  if Result then
    Log('Unpacked into ' + Dest + ' with PowerShell')
  else
    Log('Unpacking into ' + Dest + ' failed');
end;

procedure InstallExtension();
var
  Zxp, Upia: String;
  Code: Integer;
begin
  Zxp := ExpandConstant('{tmp}\nolgia-adobe.zxp');
  Upia := UpiaPath();
  if FileExists(Upia) then
  begin
    Log('Installing with Adobe''s installer: ' + Upia);
    if Exec(Upia, '/install "' + Zxp + '"', '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0) then
    begin
      InstalledHow := 'upia';
      Log('Adobe''s installer: Installation Successful');
      exit;
    end;
    Log('Adobe''s installer failed with exit code ' + IntToStr(Code) + '; unpacking for this user instead');
  end
  else
    Log('Adobe''s installer is not on this computer; unpacking for this user');
  if UnpackForThisUser(Zxp) then
    InstalledHow := 'user'
  else
  begin
    InstalledHow := '';
    SuppressibleMsgBox('NOLGIA could not be installed.' + #13#10#13#10 +
      'The page https://nolgia.ai/plugins/premiere has the other ways to install it, ' +
      'and the setup log in your Temp folder says what went wrong.', mbError, MB_OK, IDOK);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    InstallExtension();
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Upia: String;
  Code: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    Upia := UpiaPath();
    if FileExists(Upia) then
    begin
      Exec(Upia, '/remove ' + ExtensionFolder, '', SW_HIDE, ewWaitUntilTerminated, Code);
      Log('Adobe''s installer /remove: exit code ' + IntToStr(Code));
    end;
    DelTree(UserExtensionDir(), True, True, True);
  end;
end;
