// Factor FTP details: what may reach the FTP library. No server needed.
import { describe, expect, test } from 'bun:test';
import { ftpConfigProblem, uploadBatch } from '../src/outbound';

const good = { host: 'ftp.factor.example:21', user: 'acme-trucking', password: ' p@ss word!#%&"\' ', folder: 'inbox/2026' };

describe('factor FTP details', () => {
  test('ordinary details pass, with or without a folder', () => {
    expect(ftpConfigProblem(good)).toBeNull();
    expect(ftpConfigProblem({ ...good, folder: '' })).toBeNull();
    expect(ftpConfigProblem({ host: good.host, user: good.user, password: good.password })).toBeNull();
  });

  test('a line break or other hidden character is refused, and the answer names the field', () => {
    expect(ftpConfigProblem({ ...good, password: 'sec\r\nret' })).toContain('password');
    expect(ftpConfigProblem({ ...good, password: 'secret\n' })).toContain('line break');
    expect(ftpConfigProblem({ ...good, password: 'a\u0000b' })).toContain('password');
    expect(ftpConfigProblem({ ...good, user: 'acme\nDELE x' })).toContain('user name');
    expect(ftpConfigProblem({ ...good, folder: 'in\rbox' })).toContain('folder');
    expect(ftpConfigProblem({ ...good, host: 'ftp.exa\nmple.com' })).toContain('host');
    expect(ftpConfigProblem({ ...good, password: 'tab\tinside' })).toContain('password');
  });

  test('missing or non-text details are refused', () => {
    expect(ftpConfigProblem({ ...good, password: '' })).toContain('required');
    expect(ftpConfigProblem({ ...good, host: undefined })).toContain('required');
    expect(ftpConfigProblem({ ...good, password: 12345 })).toContain('text');
    expect(ftpConfigProblem({ ...good, folder: ['inbox'] })).toContain('text');
    expect(ftpConfigProblem(null)).toContain('required');
  });

  test('uploadBatch stops before it opens a connection', async () => {
    // Nothing listens on this port: reaching the network would fail with a connection error instead.
    const call = uploadBatch({ host: '127.0.0.1:9', user: 'rts', password: 'sec\r\nret' }, []);
    await expect(call).rejects.toThrow('line break');
  });
});
