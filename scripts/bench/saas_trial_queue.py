"""Run from the operator host. No Kubernetes or Administrator credentials enter the API."""
import argparse
import json
from pathlib import Path
import subprocess
import sys

from saas_trial_domain import NETWORKS, validate_request

KUBECTL = ["sudo", "-n", "k3s", "kubectl"]
API = [*KUBECTL, "-n", "konektag-api", "exec", "-i", "deploy/konektag-api", "--"]
BENCH = [*KUBECTL, "-n", "konektag-common", "exec", "-i", "deploy/konektag-erpnext-gunicorn",
         "-c", "gunicorn", "--", "env/bin/python", "-c"]
DOMAIN_SCRIPT = Path(__file__).with_name("saas_trial_domain.py").read_text(encoding="utf-8")


def confirm(key, message):
    data = json.loads(message)
    validate_request(key, data)
    # Only the locally reviewed script is executable. API output is always JSON on stdin.
    result = subprocess.run([*BENCH, DOMAIN_SCRIPT, key], input=message, text=True,
                            capture_output=True, timeout=40, check=True)
    return result.stdout.strip() == "DOMAIN_CONFIRMED"


def run(key):
    command = [*API, "node", "--input-type=module", "-e", """
      import { readFileSync } from 'node:fs';
      const sha = readFileSync('/app/active-version','utf8').trim();
      if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid release');
      process.env.SAAS_TRIAL_SITE_KEY = process.argv[1];
      await import('/app/releases/' + sha + '/dist/jobs/saas-trials.mjs');
    """, key]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as worker:
        try:
            while line := worker.stdout.readline(4097):
                if len(line) > 4096 or not line.startswith("DOMAIN "):
                    raise ValueError("Unexpected job output")
                try:
                    accepted = confirm(key, line[7:])
                except (ValueError, KeyError, TypeError, subprocess.SubprocessError):
                    accepted = False
                worker.stdin.write("CONFIRMED\n" if accepted else "REJECTED\n")
                worker.stdin.flush()
            return worker.wait(timeout=10)
        finally:
            if worker.poll() is None:
                worker.kill()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--network", required=True, choices=NETWORKS)
    sys.exit(run(parser.parse_args().network))
