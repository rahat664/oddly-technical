# Publishing vault ACL recovery — November 16, 2026

## Cause and correction

The old `Save-Vault` constructed a `DirectorySecurity` and passed it to `Set-Acl`. No audit rules were intentionally added, but PowerShell's FileSystem provider first copies **all** security-descriptor sections, including Audit/SACL. Its privilege-error fallback can retain Audit when the source's audit-protection flag differs from the destination's access-protection flag. The existing recovery directory already had a protected DACL. A regression reproduced the exact `SeSecurityPrivilege` error on a disposable protected directory under the normal Windows user.

The provider's full-descriptor and fallback behavior is visible in the [PowerShell implementation](https://github.com/PowerShell/PowerShell/blob/master/src/System.Management.Automation/namespaces/FileSystemSecurity.cs). Windows documents that [setting a SACL requires the security privilege](https://learn.microsoft.com/en-us/windows/win32/api/aclapi/nf-aclapi-setnamedsecurityinfow).

`publishing-vault-acl.ps1` now creates a security descriptor with **Access only**, then calls the supported .NET `DirectoryInfo.SetAccessControl` or `FileInfo.SetAccessControl` API directly. It never calls `Set-Acl`, changes Owner/Group/Audit, or enables privileges. It reads back and verifies the resulting protected DACL. Only the isolated recovery directory, vault file and its temporary file are modified. Unrelated ancestor directories are read for link detection, never modified. Reparse points and nonisolated directories are rejected.

The DACL grants FullControl only to:

- Authorized current account: `DODO-PC\rahat`, SID `S-1-5-21-762475937-2372511743-3707729831-1001`.
- Local SYSTEM: `S-1-5-18`.

Both the directory and vault file have protected DACLs. Directory entries inherit to contained vault files; the final vault file also has its own explicit verified DACL. There is no Everyone, Users or Authenticated Users grant. SYSTEM filesystem access does **not** imply it can decrypt another user's CurrentUser DPAPI data.

ACL preflight runs before secret prompts, decryption or credential writes. Saving rechecks access, creates an empty temporary file, restricts and verifies its DACL, and only then writes protected data. Atomic replacement preserves the existing vault if preparation fails. Windows PowerShell requires `[NullString]::Value` for the null backup-path argument to `File.Replace`; that path is exercised with dummy configuration. All ACL errors remain terminating. The temporary file is cleaned on failure.

`recover-publishing.ps1 -CheckOnly` checks the same ACL and DPAPI path without prompting, configuring apps, restarting services, reauthorizing or publishing. A custom test vault path is accepted only in this check-only wizard mode.

## Actual validation

Executed with the normal, non-elevated Windows account above. `whoami /priv` shows no SeSecurityPrivilege; the regression explicitly rejects an elevated administrator token.

- Standalone PowerShell regression: **10 checks passed**.
- Final relevant TypeScript test run: **27 tests passed, zero failures/skips**, across publishing-vault-windows, publishing-credential-recovery, publishing-oauth, publishing-account-check and publishing-scheduler-windows-launcher.
- `pnpm typecheck`: passed.
- PowerShell parser validation: four modified/added scripts passed.
- The real recovery wizard's `-CheckOnly` mode passed without elevation.
- Real vault SHA-256 compared before/after: identical. The unrelated `Harness` parent ACL compared before/after: identical. Hashes and secret contents were not printed.
- Existing persisted DPAPI values decrypted in the check-only path. A fresh PowerShell process also decrypted the disposable persisted test key.
- Original failure reproduced; DACL-only repair succeeded.
- Dummy OAuth app values were saved only in a generated disposable test vault. Existing test key ciphertext remained identical; no plaintext dummy value appeared in test output.
- Injected preflight ACL denial terminated before prompts, temporary files or writes. Injected temporary-file ACL denial terminated before writing credentials and removed the empty file.
- Existing-key initialization refusal preserved file bytes. A nonisolated directory was rejected without changing its ACL.
- Isolated scheduler lifecycle regressions passed, including single instance, stop and crash/lease recovery. They did not run against production jobs or publish.

## Scheduled-worker limitation

Read-only Task Scheduler inspection found **zero configured Oddly Technical/Harness tasks**, checking names and executable/argument references. No publishing worker was running. The existing Operator API processes are owned by `DODO-PC\rahat`, whose access and DPAPI context were preserved and tested.

Consequently there is no actual configured scheduled-worker identity/logon session under which to verify this vault. No scheduled task was created, enabled, started or modified for this fix. The isolated scheduler tests run under the current user's inherited token; they are not evidence of a nonexistent production task's DPAPI readiness. The existing DRY_RUN worker runner also does not load this recovery vault. This fix deliberately does not change worker startup behavior.

A future worker using this CurrentUser vault must run with the same authorized Windows identity and an available user DPAPI profile. S4U or another account must not be assumed to support decryption. Verify decryption within the actual configured task logon context before enabling credential-dependent work; do not grant broad filesystem access as a workaround.

## Preservation and next action

The production vault's existing DPAPI key and encrypted values remain unchanged. No production database, account record, backup, OAuth consent, provider request or publication was changed. The full interactive consent flow was not run; only its safe preflight was executed.

Safe repeatable check from the project directory:

```powershell
powershell.exe -NoProfile -NonInteractive -File .\scripts\recover-publishing.ps1 -CheckOnly
```

Normal interactive recovery remains available when the user chooses to run it. It was not launched automatically for this ACL fix.
