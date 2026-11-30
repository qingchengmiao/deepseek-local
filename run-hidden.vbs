' 静默跑脚本（无窗口）。计划任务用它包一层，避免每次 5 分钟闪一个黑框。
' 用法：wscript.exe run-hidden.vbs
Set sh = CreateObject("WScript.Shell")
sh.Run "cmd /c ""D:\Backup\Documents\deepseek-harness\default-workspace\deepseek-app\start-emotion.cmd""", 0, False
