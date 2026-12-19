# OrbSniper portable launcher.
#
# Replaces electron-builder's stock portable.nsi (see scripts/dist.js). The
# stock one unpacks the whole app into %TEMP% on EVERY launch and deletes it
# on exit, which is why OrbSniper.exe used to take ~8 seconds to open. This
# one unpacks once into a per-build cache folder and afterwards just starts
# the app from there.
#
# The app is embedded as a 7z archive: the smallest exe we can ship. It is
# unpacked straight into the cache folder; the stock macro unpacks into a
# scratch folder first and copies everything over, doubling the disk work.
#
# The cache folder name carries a build id, so a new build can never run
# stale files, and older builds are cleaned up.

!include "common.nsh"
!include "FileFunc.nsh"

CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

!ifndef APP_64
  !error "portable.nsi expects an x64 7z app package: leave portable.useZip off"
!endif
!ifndef BUILD_ID
  !error "BUILD_ID is not defined: build with npm run dist (scripts/dist.js)"
!endif

!define CACHE_ROOT "$LOCALAPPDATA\${PRODUCT_FILENAME}\runtime"
!define CACHE_DIR "${CACHE_ROOT}\${VERSION}-${BUILD_ID}"

# In MB: the unpacked app, plus the archive that lies next to it meanwhile.
!define /math UNPACKED_MB ${APP_64_UNPACKED_SIZE} / 1024
!define /math NEEDED_MB ${UNPACKED_MB} + 120

Function launchApp
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  ${StdUtils.GetAllParameters} $R0 0
  SetOutPath "${CACHE_DIR}"
  # Exec, not ExecWait: this stub has nothing left to do once the app is up.
  ClearErrors
  Exec '"${CACHE_DIR}\${APP_EXECUTABLE_FILENAME}" $R0'
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Windows did not let OrbSniper start. An antivirus may be blocking it.$\r$\n$\r$\nWindows не дала запустить OrbSniper. Возможно, его блокирует антивирус.$\r$\n$\r$\n${CACHE_DIR}"
  ${EndIf}
FunctionEnd

Function pruneOldBuilds
  FindFirst $0 $1 "${CACHE_ROOT}\*"
  loop:
    StrCmp $1 "" done
    StrCmp $1 "." next
    StrCmp $1 ".." next
    StrCmp $1 "${VERSION}-${BUILD_ID}" next
    # A build that is still running is left for another time: deleting it would
    # take away every file that is not locked at the moment. Windows does not
    # let anyone open a running exe for writing.
    ${If} ${FileExists} "${CACHE_ROOT}\$1\${APP_EXECUTABLE_FILENAME}"
      ClearErrors
      FileOpen $2 "${CACHE_ROOT}\$1\${APP_EXECUTABLE_FILENAME}" a
      IfErrors next
      FileClose $2
    ${EndIf}
    RMDir /r "${CACHE_ROOT}\$1"
  next:
    FindNext $0 $1
    Goto loop
  done:
  FindClose $0
FunctionEnd

Function .onInit
  !insertmacro check64BitAndSetRegView

  # Electron needs Windows 10. On anything older the app dies with a message
  # about a missing DLL entry point. This value first appeared in Windows 10.
  ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentMajorVersionNumber"
  ${If} $0 == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "OrbSniper needs 64-bit Windows 10 or 11.$\r$\n$\r$\nOrbSniper работает только на 64-битной Windows 10 или 11."
    Quit
  ${EndIf}

  # Fast path: this exact build is already unpacked.
  ${If} ${FileExists} "${CACHE_DIR}\.complete"
  ${AndIf} ${FileExists} "${CACHE_DIR}\${APP_EXECUTABLE_FILENAME}"
    Call launchApp
    Quit
  ${EndIf}

  # A double-click while the first unpack is still running must not start a
  # second unpack into the same folder. The first one launches the app.
  System::Call 'kernel32::CreateMutex(p 0, i 1, t "OrbSniperPortableUnpack") p .r1 ?e'
  Pop $R0
  ${If} $R0 == 183
    Quit
  ${EndIf}

  # Everything happens right here in .onInit: the installer window is never
  # created, and Banner (unlike in a silent install) actually shows.
  Call unpack
  Call launchApp
  Quit
FunctionEnd

Function unpack
  # A full disk would leave half an app behind, and NSIS does not notice.
  ${GetRoot} "$LOCALAPPDATA" $0
  ClearErrors
  ${DriveSpace} "$0\" "/D=F /S=M" $1
  ${IfNot} ${Errors}
  ${AndIf} $1 < ${NEEDED_MB}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Not enough space on drive $0 - OrbSniper needs ${NEEDED_MB} MB, $1 MB are free.$\r$\n$\r$\nНа диске $0 мало места: нужно ${NEEDED_MB} МБ, свободно $1 МБ."
    Quit
  ${EndIf}

  InitPluginsDir
  # Only the first launch gets here, so say why it takes a moment.
  # The banner is small: one short line in both languages is all that fits.
  Banner::show /NOUNLOAD "Unpacking… / Распаковка…"

  RMDir /r "${CACHE_DIR}"
  SetOutPath "${CACHE_DIR}"

  # The archive is already 7z-compressed: compressing it again saves nothing.
  !ifdef COMPRESS
    SetCompress off
  !endif
  File /oname=$PLUGINSDIR\app-64.7z "${APP_64}"
  !ifdef COMPRESS
    SetCompress "${COMPRESS}"
  !endif

  Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
  Delete "$PLUGINSDIR\app-64.7z"

  # The unpacker reports nothing, so weigh the result: an antivirus may have
  # taken a file away, or the disk may have filled up after all.
  ${GetSize} "${CACHE_DIR}" "/S=0M" $0 $1 $2
  IntOp $0 $0 + 2
  ${IfNot} ${FileExists} "${CACHE_DIR}\${APP_EXECUTABLE_FILENAME}"
  ${OrIf} $0 < ${UNPACKED_MB}
    Banner::destroy
    SetOutPath "$PLUGINSDIR"   # a working folder cannot be deleted
    RMDir /r "${CACHE_DIR}"
    MessageBox MB_OK|MB_ICONEXCLAMATION "OrbSniper could not be unpacked completely. Check the free disk space and whether an antivirus is blocking it, then start it again.$\r$\n$\r$\nНе удалось полностью распаковать OrbSniper. Проверь место на диске и антивирус, затем запусти снова.$\r$\n$\r$\n${CACHE_DIR}"
    Quit
  ${EndIf}

  # Written last: an unpack that was interrupted is simply redone next time.
  FileOpen $0 "${CACHE_DIR}\.complete" w
  FileWrite $0 "${VERSION}-${BUILD_ID}"
  FileClose $0

  Call pruneOldBuilds
  Banner::destroy
FunctionEnd

# Never reached (.onInit always quits), but NSIS wants a section.
Section
SectionEnd
