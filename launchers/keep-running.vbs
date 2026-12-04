' Hidden launcher for the profile's keepRunning programs (docs/CONTRACT.md, Programs kept running).
' Runs its arguments as one command with no window, waits for it, and quits with its exit code,
' so the agenv-<id> task's failure restart sees a program that ended in failure.
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count = 0 Then WScript.Quit 2
command = ""
For Each word In WScript.Arguments
    If word = "" Or InStr(word, " ") > 0 Or InStr(word, vbTab) > 0 Then word = Chr(34) & word & Chr(34)
    command = command & " " & word
Next
WScript.Quit shell.Run(Mid(command, 2), 0, True)
