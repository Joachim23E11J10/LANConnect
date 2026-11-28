; Règle de pare-feu Windows pour LANConnect : réseaux PRIVÉS uniquement (le pare-feu n'est pas désactivé).
!macro customInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="LANConnect"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="LANConnect" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" enable=yes profile=private'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="LANConnect"'
!macroend
