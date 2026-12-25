import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const SCRIPT = fs.readFileSync(path.join(__dirname, '../../src/ssm/process-object.sh'), 'utf-8');

/** Run the batch the way the SSM document does, with a stub in place of the AWS CLI. */
function runBatch(awsStub: string): { status: number | null; stdout: string; stderr: string; leftovers: string[] } {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'process-object-'));
    try {
        const script = ['set -euo pipefail', `aws() { ${awsStub}; }`, SCRIPT, "process_object 'bucket' 'inbound/a.csv' 'processed/'"].join('\n');
        const result = spawnSync('bash', ['-c', script], { encoding: 'utf-8', env: { ...process.env, TMPDIR: tmp } });
        return { status: result.status, stdout: result.stdout, stderr: result.stderr, leftovers: fs.readdirSync(tmp) };
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

describe('process-object.sh', () => {
    test('exits with 0 after a successful batch and removes its work directory', () => {
        const result = runBatch('case "$3" in s3://*) printf "a\\nb\\n" > "$4" ;; esac');
        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('processed inbound/a.csv: 2 lines');
        expect(result.status).toBe(0);
        expect(result.leftovers).toEqual([]);
    });

    test('exits with an error when the object cannot be downloaded', () => {
        const result = runBatch('return 1');
        expect(result.status).not.toBe(0);
        expect(result.leftovers).toEqual([]);
    });
});
