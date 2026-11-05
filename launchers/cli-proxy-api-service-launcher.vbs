' Portable hidden launcher for the manifest-owned cli-proxy-api release.
Set shell = CreateObject("WScript.Shell")
cpaHome = shell.Environment("USER")("CLI_PROXY_API_HOME")
If cpaHome = "" Then cpaHome = shell.ExpandEnvironmentStrings("%CLI_PROXY_API_HOME%")
If cpaHome = "" Or cpaHome = "%CLI_PROXY_API_HOME%" Then WScript.Quit 2
shell.CurrentDirectory = cpaHome
command = Chr(34) & cpaHome & "\cli-proxy-api.exe" & Chr(34) & " -config " & Chr(34) & cpaHome & "\config.yaml" & Chr(34)
WScript.Quit shell.Run(command, 0, True)
