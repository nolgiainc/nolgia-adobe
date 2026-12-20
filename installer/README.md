# Installers

Double-click installers for the signed `.zxp`, so nobody has to paste a
command to install NOLGIA for Adobe:

- `NOLGIA-for-Adobe-<version>-Setup.exe` for Windows ([`windows/`](windows/), Inno Setup 6)
- `NOLGIA-for-Adobe-<version>.pkg` for macOS ([`mac/`](mac/), `pkgbuild` and `productbuild`)

Both do the same thing:

1. Ask the person to close Premiere Pro, After Effects and Illustrator. The
   Windows installer finds them open and waits; the Mac welcome page says it.
2. Install the `.zxp` with Adobe's own installer (UPIA, part of the Creative
   Cloud app), exactly as the command on the plugin page does.
3. If Adobe's installer is not there, or it fails, unpack the `.zxp` into the
   person's own CEP extensions folder (`%APPDATA%\Adobe\CEP\extensions\NOLGIA`,
   `~/Library/Application Support/Adobe/CEP/extensions/NOLGIA`). The package
   is signed, so it loads there without a debug setting.
4. End on "Open Premiere Pro, After Effects or Illustrator and choose Window >
   Extensions > NOLGIA, then click Sign in."

The Windows installer needs no administrator rights and adds "NOLGIA for
Adobe" to Apps, whose uninstaller removes the extension again (with Adobe's
installer and from the person's folder). The Mac package asks for the Mac
password, as every package does; its log is `/tmp/nolgia-adobe-install.log`.

## Building

The workflow [`installers.yml`](../.github/workflows/installers.yml) builds
both from the `.zxp` attached to a release, installs each on a runner, checks
the installed version and signature, removes the Windows one again, and
attaches them to the release. It runs when an `adobe-v*` release is published,
on pull requests that change `installer/`, and by hand (Actions > Installers >
Run workflow, with the tag, and upload on to attach them).

Locally:

```sh
# Windows (Inno Setup 6)
ISCC /DAppVersion=0.3.1 /DZxp=C:\path\nolgia-adobe-0.3.1.zxp /Odist installer\windows\nolgia-adobe.iss
# macOS
installer/mac/build-pkg.sh dist/nolgia-adobe-0.3.1.zxp dist
```

## Signing

Unsigned, Windows SmartScreen shows "Windows protected your PC" the first time
(More info, then Run anyway) and macOS Gatekeeper asks the person to allow the
package in System Settings > Privacy & Security (Open Anyway). Signing removes
both. The workflow signs when these repository secrets are set, and skips
signing otherwise:

| Secret | What it is |
| --- | --- |
| `WINDOWS_CERT_PFX_BASE64` | a code signing certificate (`.pfx`), base64 |
| `WINDOWS_CERT_PASSWORD` | its password |
| `MAC_INSTALLER_P12_BASE64` | the Apple "Developer ID Installer" certificate (`.p12`), base64 |
| `MAC_INSTALLER_P12_PASSWORD` | its password |
| `MAC_INSTALLER_IDENTITY` | its name, `Developer ID Installer: <name> (<team id>)` |
| `APPLE_ID`, `APPLE_TEAM_ID`, `APPLE_APP_PASSWORD` | notarize and staple the package (an app-specific password) |

Or, for Windows, Microsoft Artifact Signing (formerly Azure Trusted Signing), which
signs in Azure with no certificate file. It runs when the repository variable
`ARTIFACT_SIGNING_ACCOUNT` is set:

| Name | Kind | What it is |
| --- | --- | --- |
| `ARTIFACT_SIGNING_ENDPOINT` | variable | the account's region endpoint, for example `https://eus.codesigning.azure.net/` |
| `ARTIFACT_SIGNING_ACCOUNT` | variable | the Artifact Signing account name |
| `ARTIFACT_SIGNING_PROFILE` | variable | the Public Trust certificate profile name |
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | secrets | an app registration with the Artifact Signing Certificate Profile Signer role on that profile |

The Apple certificate needs a membership of the Apple Developer Program. A
Windows signature names NOLGIA as the publisher; SmartScreen can still warn
until the publisher has some download history.
