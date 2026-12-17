"""A worker cannot execute the reviewed script until its parent owns its job."""
import hashlib
from pathlib import Path
import sys
import types


def main():
    # EOF on parent death before assignment means no side effect is authorized.
    if sys.stdin is None or sys.stdin.buffer.readline(33) != b'OWNED\n':
        return 2
    # Arguments come from the parent's already-read intent; do not reread a
    # launch file that could have been replaced after validation.
    script, expected, directory = sys.argv[1:4]
    work = Path(directory)
    with (work/'maintenance.log').open('a', encoding='utf8', buffering=1) as out, \
         (work/'maintenance.err').open('a', encoding='utf8', buffering=1) as err:
        sys.stdout, sys.stderr = out, err
        try:
            script = Path(script)
            data = script.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise RuntimeError('Reviewed maintenance script changed.')
            sys.argv = [str(script)]
            sys.path[0] = str(script.parent)
            module = types.ModuleType('__main__')
            module.__dict__.update(__file__=str(script), __package__=None, __cached__=None, __spec__=None)
            sys.modules['__main__'] = module
            exec(compile(data, str(script), 'exec'), module.__dict__)
        except SystemExit as exc:
            if exc.code is None: return 0
            if isinstance(exc.code, int): return exc.code
            print(exc.code, file=err)
            return 1
        except BaseException:
            import traceback
            traceback.print_exc()
            return 1
        finally:
            sys.stdout, sys.stderr = sys.__stdout__, sys.__stderr__
    return 0


if __name__ == '__main__':
    sys.exit(main())
