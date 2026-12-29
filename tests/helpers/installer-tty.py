"""Run sh -s on the caller's pipe, with optional answers on /dev/tty."""
import errno
import json
import os
import pty
import sys
import termios
from pathlib import Path

answers = json.loads(sys.argv[1])
# Match the documented "| sh" invocation exactly in the default path.
command = ["/bin/sh"]
if sys.argv[2:]:
    command.extend(["-s", "--", *sys.argv[2:]])
if answers is None:
    os.setsid()  # Never inherit a developer's controlling terminal.
    os.execv(command[0], command)

source = os.dup(0)
scenario = os.environ.get("FAIL")
redirect = {"stdout": 1, "stderr": 2}.get(scenario)
detached = answers == "detached"
if detached:
    answers = []
if redirect:
    pipe = os.dup(redirect)
pid, master = pty.fork()
if pid == 0:
    os.dup2(source, 0)
    if redirect:
        os.dup2(pipe, redirect)
    if detached:
        # Retain two terminal outputs without a controlling terminal.
        child = os.fork()
        if child:
            os._exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))
        os.setsid()
    os.execv(command[0], command)

# Keep input out of the transcript. EOF makes unexpected prompts fail
# immediately instead of relying on delays between simulated keystrokes.
attrs = termios.tcgetattr(master)
attrs[3] &= ~termios.ECHO
termios.tcsetattr(master, termios.TCSANOW, attrs)
prompt = {"menu-created": "部署方式 [1]", "menu-replaced": "选择操作 [1]",
          "menu-in-place": "选择操作 [1]",
          "menu-removed": "选择操作 [1]", "menu-bound": "选择操作 [1]",
          "changed-config": "按原配置继续", "changed-restore": "按原配置继续",
          "changed-setup": "重新生成"}.get(scenario)
if prompt:
    reply = answers.pop()
    output = bytearray()
os.write(master, "".join(line + "\n" for line in answers).encode() + (b"" if prompt else b"\x04"))
while True:
    try:
        chunk = os.read(master, 8192)
    except OSError as error:
        if error.errno != errno.EIO:  # Linux signals PTY closure with EIO.
            raise
        break
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
    if prompt:
        output.extend(chunk)
        if prompt.encode() in output:
            # Commit the simulated parallel operation before replying.
            target = Path(os.environ["KIT"])
            if scenario == "changed-restore":
                (target / ".restore-pending").mkdir()
            elif scenario == "menu-bound":
                (target / ".restore-pending" / ("sha256-" + "a" * 64)).mkdir()
            elif scenario == "menu-removed":
                (target / "compose.yaml").rename(target / "previous")
            elif scenario == "menu-in-place":
                config = target / "compose.yaml"
                config.write_bytes(config.read_bytes().replace(b"18788", b"18789"))
                (target / "edited").touch()
            else:
                (target / "replacement").replace(target / "compose.yaml")
            os.write(master, reply.encode() + b"\n\x04")
            prompt = None
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
