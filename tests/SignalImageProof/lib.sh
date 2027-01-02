# Shared by docker.sh and k3s.sh. The output goes to a public log: only names of checks, versions, counts and yes or no.
failed=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1: $2"; else echo "FAIL $1: $2 instead of $3"; failed=1; fi; }
until_ok() { for _ in $(seq "${TRIES:-60}"); do "$@" >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
# What the start program says when a service does not come up. Numbers of accounts are taken out.
words() { sed -E 's/\+[0-9]+/+.../g; s/^/    | /' | sed -n 1,30p; }
finish() { if [ $failed = 0 ]; then echo 'ALL PASS'; else exit 1; fi; }
# <folder>: "<version of the account file> <version of the database>". A copy is opened, because opening can write.
versions() {
  sudo python3 -I - "$1" <<'PY'
import glob, json, os, shutil, sqlite3, sys, tempfile
work = tempfile.mkdtemp(); shutil.copytree(sys.argv[1], work + '/d')
account = [f for f in glob.glob(work + '/d/*') if os.path.isfile(f) and not f.endswith('.json')][0]
base = glob.glob(work + '/d/*.d/account.db')
print(json.load(open(account))['version'], sqlite3.connect(base[0]).execute('pragma user_version').fetchone()[0] if base else '-')
shutil.rmtree(work)
PY
}
# Java of the image itself asks for a certificate, so the check goes the way signal-cli would.
CERTIFICATE='"$(dirname "$(readlink -f /usr/bin/java)")"/keytool -printcert -sslserver example.com:443 2>/dev/null | grep -q "^Owner" && echo yes || echo no'
