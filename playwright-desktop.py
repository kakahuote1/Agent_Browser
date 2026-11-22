"""Launch the WebKit worker on a Windows desktop that is never made visible."""
import ctypes
from ctypes import wintypes as w
import msvcrt
import os
import subprocess
import sys
import uuid

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
user32.CreateDesktopW.argtypes = (w.LPCWSTR, w.LPCWSTR, w.LPVOID, w.DWORD, w.DWORD, w.LPVOID)
user32.CreateDesktopW.restype = w.HANDLE
user32.SetThreadDesktop.argtypes = (w.HANDLE,)
user32.GetThreadDesktop.argtypes = (w.DWORD,)
user32.GetThreadDesktop.restype = w.HANDLE
user32.CloseDesktop.argtypes = (w.HANDLE,)
kernel32.GetCurrentThreadId.restype = w.DWORD
kernel32.CloseHandle.argtypes = (w.HANDLE,)
kernel32.WaitForSingleObject.argtypes = (w.HANDLE, w.DWORD)
kernel32.WaitForSingleObject.restype = w.DWORD
kernel32.GetExitCodeProcess.argtypes = (w.HANDLE, ctypes.POINTER(w.DWORD))


class SecurityAttributes(ctypes.Structure):
    _fields_ = [("nLength", w.DWORD), ("lpSecurityDescriptor", w.LPVOID), ("bInheritHandle", w.BOOL)]


class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("lpReserved", w.LPWSTR), ("lpDesktop", w.LPWSTR), ("lpTitle", w.LPWSTR),
        ("dwX", w.DWORD), ("dwY", w.DWORD), ("dwXSize", w.DWORD), ("dwYSize", w.DWORD),
        ("dwXCountChars", w.DWORD), ("dwYCountChars", w.DWORD), ("dwFillAttribute", w.DWORD),
        ("dwFlags", w.DWORD), ("wShowWindow", w.WORD), ("cbReserved2", w.WORD), ("lpReserved2", w.LPVOID),
        ("hStdInput", w.HANDLE), ("hStdOutput", w.HANDLE), ("hStdError", w.HANDLE),
    ]


class ProcessInfo(ctypes.Structure):
    _fields_ = [("hProcess", w.HANDLE), ("hThread", w.HANDLE), ("dwProcessId", w.DWORD), ("dwThreadId", w.DWORD)]


kernel32.CreateProcessW.argtypes = (
    w.LPCWSTR, w.LPWSTR, w.LPVOID, w.LPVOID, w.BOOL, w.DWORD, w.LPVOID, w.LPCWSTR,
    ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInfo),
)


def run(argv):
    name = "AgentBrowserWebKit-" + uuid.uuid4().hex
    original = user32.GetThreadDesktop(kernel32.GetCurrentThreadId())
    attrs = SecurityAttributes(ctypes.sizeof(SecurityAttributes), None, True)
    desktop = user32.CreateDesktopW(name, None, None, 0, 0x02000002, ctypes.byref(attrs))
    if not desktop:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        startup = StartupInfo()
        startup.cb = ctypes.sizeof(startup)
        startup.lpDesktop = name
        startup.dwFlags = 0x100 | 0x80  # STARTF_USESTDHANDLES | STARTF_FORCEOFFFEEDBACK
        handles = [msvcrt.get_osfhandle(fd) for fd in (0, 1, 2)]
        for handle in handles:
            os.set_handle_inheritable(handle, True)
        startup.hStdInput, startup.hStdOutput, startup.hStdError = handles
        process = ProcessInfo()
        command = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
        if not kernel32.CreateProcessW(argv[0], command, None, None, True, 0x08000000, None, None,
                                       ctypes.byref(startup), ctypes.byref(process)):
            raise ctypes.WinError(ctypes.get_last_error())
        kernel32.CloseHandle(process.hThread)
        try:
            code = w.DWORD()
            if kernel32.WaitForSingleObject(process.hProcess, 0xFFFFFFFF) != 0 or not kernel32.GetExitCodeProcess(process.hProcess, ctypes.byref(code)):
                raise ctypes.WinError(ctypes.get_last_error())
            return code.value
        finally:
            kernel32.CloseHandle(process.hProcess)
    finally:
        user32.SetThreadDesktop(original)
        user32.CloseDesktop(desktop)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1:]))
