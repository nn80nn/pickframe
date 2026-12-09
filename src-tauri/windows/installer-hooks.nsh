!include "${TAURIDIR}/windows/associations.nsh"
!define PICKFRAME_PHOTO_CLASS "PickFrame.Photo"
!define PICKFRAME_CAPABILITIES "Software\PickFrame\Capabilities"
!define PICKFRAME_THUMB "{A0262338-B8D9-4F45-A008-FE3F3AF38350}"
!define THUMB_INTERFACE "{E357FCCD-A995-4576-B01F-234630154E96}"

!macro PickFrameRegisterExtension EXT KIND
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "${PICKFRAME_PHOTO_CLASS}" ""
  WriteRegStr SHCTX "Software\Classes\.${EXT}\OpenWithList\${MAINBINARYNAME}.exe" "" ""
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".${EXT}" ""
  WriteRegStr SHCTX "${PICKFRAME_CAPABILITIES}\FileAssociations" ".${EXT}" "${PICKFRAME_PHOTO_CLASS}"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\PickFramePreview" "" "Preview with PickFrame"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\PickFramePreview" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\PickFramePreview\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  !if "${KIND}" == "raw"
    ; Respect thumbnail providers registered for this extension or its default class.
    ReadRegStr $0 HKCR ".${EXT}\ShellEx\${THUMB_INTERFACE}" ""
    ReadRegStr $1 HKCR "SystemFileAssociations\.${EXT}\ShellEx\${THUMB_INTERFACE}" ""
    ReadRegStr $2 HKCR ".${EXT}" ""
    ${If} $2 != ""
      ReadRegStr $2 HKCR "$2\ShellEx\${THUMB_INTERFACE}" ""
    ${EndIf}
    ${If} $0 == ""
    ${AndIf} $1 == ""
    ${AndIf} $2 == ""
      WriteRegStr SHCTX "Software\Classes\.${EXT}\ShellEx\${THUMB_INTERFACE}" "" "${PICKFRAME_THUMB}"
    ${EndIf}
  !endif
!macroend

!macro PickFrameUnregisterExtension EXT KIND
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\PickFramePreview"
  DeleteRegKey /ifempty SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell"
  DeleteRegKey /ifempty SHCTX "Software\Classes\SystemFileAssociations\.${EXT}"
  DeleteRegValue SHCTX "Software\Classes\.${EXT}\OpenWithProgids" "${PICKFRAME_PHOTO_CLASS}"
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}\OpenWithProgids"
  DeleteRegKey SHCTX "Software\Classes\.${EXT}\OpenWithList\${MAINBINARYNAME}.exe"
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}\OpenWithList"
  !if "${KIND}" == "raw"
    ReadRegStr $0 SHCTX "Software\Classes\.${EXT}\ShellEx\${THUMB_INTERFACE}" ""
    ${If} $0 == "${PICKFRAME_THUMB}"
      DeleteRegValue SHCTX "Software\Classes\.${EXT}\ShellEx\${THUMB_INTERFACE}" ""
      DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}\ShellEx\${THUMB_INTERFACE}"
      DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}\ShellEx"
    ${EndIf}
  !endif
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${EXT}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  SetOutPath "$INSTDIR"
  ; An isolated thumbnail host may still be holding the same DLL during a reinstall.
  SetOverwrite try
  File "/oname=pickframe-thumbnail-${VERSION}.dll" "${TAURIDIR}/windows/thumbnail-provider.dll"
  SetOverwrite on
  WriteRegStr SHCTX "Software\Classes\CLSID\${PICKFRAME_THUMB}" "" "PickFrame RAW Thumbnail Provider"
  WriteRegStr SHCTX "Software\Classes\CLSID\${PICKFRAME_THUMB}\InprocServer32" "" "$INSTDIR\pickframe-thumbnail-${VERSION}.dll"
  WriteRegStr SHCTX "Software\Classes\CLSID\${PICKFRAME_THUMB}\InprocServer32" "ThreadingModel" "Apartment"
  WriteRegStr SHCTX "Software\Classes\${PICKFRAME_PHOTO_CLASS}" "" "PickFrame photo"
  WriteRegStr SHCTX "Software\Classes\${PICKFRAME_PHOTO_CLASS}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\${PICKFRAME_PHOTO_CLASS}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "PickFrame"
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr SHCTX "Software\Microsoft\Windows\CurrentVersion\App Paths\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe"
  WriteRegStr SHCTX "${PICKFRAME_CAPABILITIES}" "ApplicationName" "PickFrame"
  WriteRegStr SHCTX "${PICKFRAME_CAPABILITIES}" "ApplicationDescription" "View and cull photos and images"
  WriteRegStr SHCTX "${PICKFRAME_CAPABILITIES}" "ApplicationIcon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\RegisteredApplications" "PickFrame" "${PICKFRAME_CAPABILITIES}"
  !insertmacro PickFrameFileTypes PickFrameRegisterExtension
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro PickFrameFileTypes PickFrameUnregisterExtension
  DeleteRegKey SHCTX "Software\Classes\Applications\${MAINBINARYNAME}.exe"
  DeleteRegKey SHCTX "Software\Microsoft\Windows\CurrentVersion\App Paths\${MAINBINARYNAME}.exe"
  DeleteRegValue SHCTX "Software\RegisteredApplications" "PickFrame"
  DeleteRegKey SHCTX "${PICKFRAME_CAPABILITIES}"
  DeleteRegKey /ifempty SHCTX "Software\PickFrame"
  DeleteRegKey SHCTX "Software\Classes\${PICKFRAME_PHOTO_CLASS}"
  DeleteRegKey SHCTX "Software\Classes\CLSID\${PICKFRAME_THUMB}"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  Delete /REBOOTOK "$INSTDIR\pickframe-thumbnail-${VERSION}.dll"
!macroend
