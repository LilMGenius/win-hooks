' Hidden launcher for the profile's keepRunning programs (docs/CONTRACT.md, Programs kept running).
' Arguments: <restart count> <restart seconds> <program> [<argument>...]. Runs the program with no
' window and waits for it. A program that ends with 0 is done; one that ends otherwise is started
' again after <restart seconds>, at most <restart count> times, and the last exit code is returned.
' Task Scheduler's own failure restart starts again only a task that failed to start, not one whose
' program exited non-zero (measured 2026-12-05 on a runner), so the restart lives here.
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count < 3 Then WScript.Quit 2
count = CLng(WScript.Arguments(0))
seconds = CLng(WScript.Arguments(1))
command = ""
For i = 2 To WScript.Arguments.Count - 1
    word = WScript.Arguments(i)
    If word = "" Or InStr(word, " ") > 0 Or InStr(word, vbTab) > 0 Then word = Chr(34) & word & Chr(34)
    command = command & " " & word
Next
command = Mid(command, 2)
tries = 0
Do
    code = shell.Run(command, 0, True)
    If code = 0 Or tries >= count Then WScript.Quit code
    tries = tries + 1
    WScript.Sleep seconds * 1000
Loop
