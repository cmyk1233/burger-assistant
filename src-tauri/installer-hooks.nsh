!macro NSIS_HOOK_POSTINSTALL
  IfFileExists "$EXEDIR\Burger Library\knowledge.sqlite.zst" 0 +5
  CreateDirectory "$LOCALAPPDATA\app.burger.desktop\data"
  FileOpen $0 "$LOCALAPPDATA\app.burger.desktop\data\pending-library.txt" w
  FileWriteUTF16LE $0 "$EXEDIR\Burger Library\knowledge.sqlite.zst"
  FileClose $0
!macroend
