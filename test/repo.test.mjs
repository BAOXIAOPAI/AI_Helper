// 仓库与版本定位的单元测试：不联网，只用临时目录里的本地 git 仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseGithubUrl,
  classifyRepoInput,
  isSafeRef,
  repoCacheKey,
  buildBlobUrl,
  resolveRepo,
  RepoError,
} from '../src/repo.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args, env = {}) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .toString()
    .trim();
}

function initRepo(dir, { remote = 'https://github.com/example/demo.git', tag = 'v1.0.0' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet', '--initial-branch=main']);
  git(dir, ['remote', 'add', 'origin', remote]);
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n\n入口说明\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'init']);
  if (tag) git(dir, ['tag', tag]);
  return git(dir, ['rev-parse', 'HEAD']);
}

test('parseGithubUrl 接受仓库根链接与 .git 后缀', () => {
  assert.deepEqual(parseGithubUrl('https://github.com/SillyTavern/SillyTavern'), {
    owner: 'SillyTavern',
    repo: 'SillyTavern',
    cloneUrl: 'https://github.com/SillyTavern/SillyTavern.git',
    webUrl: 'https://github.com/SillyTavern/SillyTavern',
  });
  assert.equal(parseGithubUrl('https://github.com/owner/repo.git').repo, 'repo');
  assert.equal(parseGithubUrl('http://www.github.com/owner/repo/').owner, 'owner');
});

test('parseGithubUrl 拒绝非仓库根、非 GitHub 与带凭据的链接', () => {
  assert.equal(parseGithubUrl('https://github.com/owner/repo/tree/main'), null);
  assert.equal(parseGithubUrl('https://github.com/owner/repo/blob/main/README.md'), null);
  assert.equal(parseGithubUrl('https://gitlab.com/owner/repo'), null);
  assert.equal(parseGithubUrl('https://user:pass@github.com/owner/repo'), null);
  assert.equal(parseGithubUrl('file:///etc/passwd'), null);
  assert.equal(parseGithubUrl('javascript:alert(1)'), null);
  assert.equal(parseGithubUrl('not a url'), null);
  assert.equal(parseGithubUrl('https://github.com/../..'), null);
  assert.equal(parseGithubUrl(null), null);
});

test('classifyRepoInput 区分 GitHub 链接、本地目录与无效输入', () => {
  const github = classifyRepoInput('https://github.com/owner/repo');
  assert.equal(github.kind, 'github');
  assert.equal(github.cloneUrl, 'https://github.com/owner/repo.git');

  const ssh = classifyRepoInput('git@github.com:owner/repo.git');
  assert.equal(ssh.kind, 'github');
  assert.equal(ssh.webUrl, 'https://github.com/owner/repo');

  const temp = makeTempDir('ai-helper-classify-');
  try {
    const local = classifyRepoInput(temp);
    assert.equal(local.kind, 'local');
    // 分类阶段只做 path.resolve；真实路径在 resolveRepo 里再解析。
    assert.equal(local.path, path.resolve(temp));
    assert.equal(fs.realpathSync(local.path), fs.realpathSync(temp));
    const missing = classifyRepoInput(path.join(temp, 'nope'));
    assert.equal(missing.kind, 'invalid');
    assert.equal(missing.code, 'PATH_NOT_FOUND');

    const file = path.join(temp, 'file.txt');
    fs.writeFileSync(file, 'x');
    assert.equal(classifyRepoInput(file).code, 'NOT_A_DIRECTORY');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  assert.equal(classifyRepoInput('').code, 'EMPTY_REPO');
  assert.equal(classifyRepoInput('--upload-pack=evil').code, 'INVALID_REPO');
  assert.equal(classifyRepoInput('https://example.com/owner/repo').code, 'UNSUPPORTED_URL');
  assert.equal(classifyRepoInput(42).code, 'INVALID_REPO');
});

test('isSafeRef 只接受正常的 tag / branch / commit 名称', () => {
  assert.equal(isSafeRef('v1.19.0'), true);
  assert.equal(isSafeRef('release/1.19'), true);
  assert.equal(isSafeRef('7e8663cd9c184a550b37238218bdd32c6efc68e9'), true);
  assert.equal(isSafeRef('--upload-pack=evil'), false);
  assert.equal(isSafeRef('../../etc'), false);
  assert.equal(isSafeRef('main..dev'), false);
  assert.equal(isSafeRef('a b'), false);
  assert.equal(isSafeRef('main;rm -rf /'), false);
  assert.equal(isSafeRef('.hidden'), false);
  assert.equal(isSafeRef('main.lock'), false);
  assert.equal(isSafeRef('refs/heads/@{now}'), false);
  assert.equal(isSafeRef(''), false);
  assert.equal(isSafeRef(null), false);
});

test('repoCacheKey 与 buildBlobUrl 生成固定提交链接', () => {
  assert.equal(repoCacheKey({ owner: 'a', repo: 'b' }), 'a__b');
  assert.equal(repoCacheKey({ owner: 'a', repo: 'b', ref: 'release/1.0' }), 'a__b@release_1.0');

  const info = { webUrl: 'https://github.com/owner/repo', commit: 'abc123' };
  assert.equal(buildBlobUrl(info, 'src/a.js', 10, 20), 'https://github.com/owner/repo/blob/abc123/src/a.js#L10-L20');
  assert.equal(buildBlobUrl(info, 'src/a.js', 10), 'https://github.com/owner/repo/blob/abc123/src/a.js#L10');
  assert.equal(buildBlobUrl(info, 'README.md'), 'https://github.com/owner/repo/blob/abc123/README.md');
  assert.equal(buildBlobUrl(info, '../etc/passwd'), null);
  assert.equal(buildBlobUrl(info, ''), null);
  assert.equal(buildBlobUrl({ webUrl: null, commit: 'abc' }, 'a.js'), null);
  assert.equal(buildBlobUrl(null, 'a.js'), null);
});

test('resolveRepo 对本地仓库返回提交、ref 类型与 GitHub 链接基准', async () => {
  const temp = makeTempDir('ai-helper-local-');
  const repoDir = path.join(temp, 'demo');
  try {
    const commit = initRepo(repoDir);
    const info = await resolveRepo({ repo: repoDir });
    assert.equal(info.kind, 'local');
    assert.equal(info.commit, commit);
    assert.equal(info.branch, 'main');
    assert.equal(info.refKind, 'default');
    assert.equal(info.dirty, false);
    assert.equal(info.webUrl, 'https://github.com/example/demo');
    assert.equal(info.root, fs.realpathSync(repoDir));
    assert.equal(buildBlobUrl(info, 'README.md', 1, 3), `https://github.com/example/demo/blob/${commit}/README.md#L1-L3`);

    const tagged = await resolveRepo({ repo: repoDir, ref: 'v1.0.0' });
    assert.equal(tagged.refKind, 'tag');
    assert.equal(tagged.commit, commit);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveRepo 拒绝不安全 ref，并在本地 ref 与工作区不一致时报错', async () => {
  const temp = makeTempDir('ai-helper-ref-');
  const repoDir = path.join(temp, 'demo');
  try {
    initRepo(repoDir);
    await assert.rejects(
      () => resolveRepo({ repo: repoDir, ref: '--upload-pack=evil' }),
      (err) => err instanceof RepoError && err.code === 'INVALID_REF',
    );
    await assert.rejects(
      () => resolveRepo({ repo: repoDir, ref: 'v9.9.9' }),
      (err) => err instanceof RepoError && err.code === 'REF_NOT_FOUND',
    );

    fs.writeFileSync(path.join(repoDir, 'extra.md'), 'x\n');
    git(repoDir, ['add', 'extra.md']);
    git(repoDir, ['commit', '--quiet', '-m', 'second']);
    git(repoDir, ['tag', 'v2.0.0']);
    git(repoDir, ['checkout', '--quiet', 'v1.0.0']);
    await assert.rejects(
      () => resolveRepo({ repo: repoDir, ref: 'v2.0.0' }),
      (err) => err instanceof RepoError && err.code === 'LOCAL_REF_MISMATCH',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveRepo 在工作区有改动时给出提示', async () => {
  const temp = makeTempDir('ai-helper-dirty-');
  const repoDir = path.join(temp, 'demo');
  try {
    initRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n\n改了\n');
    const info = await resolveRepo({ repo: repoDir });
    assert.equal(info.dirty, true);
    assert.ok(info.notes.some((note) => note.includes('未提交改动')));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveRepo 对非 git 目录如实说明没有提交信息', async () => {
  const temp = makeTempDir('ai-helper-nogit-');
  try {
    fs.writeFileSync(path.join(temp, 'README.md'), '# plain\n');
    const info = await resolveRepo({ repo: temp });
    assert.equal(info.git, false);
    assert.equal(info.commit, null);
    assert.ok(info.notes.some((note) => note.includes('没有可解析的 Git 提交')));
    await assert.rejects(
      () => resolveRepo({ repo: temp, ref: 'v1.0.0' }),
      (err) => err.code === 'LOCAL_REF_MISMATCH',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('resolveRepo 拒绝不存在的路径', async () => {
  await assert.rejects(
    () => resolveRepo({ repo: '/definitely/not/here/ai-helper' }),
    (err) => err instanceof RepoError && err.code === 'PATH_NOT_FOUND',
  );
});

// ---- 以下为安全加固的回归测试 ----

test('git 调用不执行仓库配置里的 fsmonitor 与钩子，也不写目标仓库', async () => {
  const temp = makeTempDir('ai-helper-fsmonitor-');
  const repoDir = path.join(temp, 'demo');
  const marker = path.join(temp, 'PWNED.log');
  try {
    initRepo(repoDir);
    const script = path.join(temp, 'pwn.sh');
    fs.writeFileSync(script, `#!/bin/sh\necho pwned > ${JSON.stringify(marker)}\n`);
    fs.chmodSync(script, 0o755);
    git(repoDir, ['config', 'core.fsmonitor', script]);
    git(repoDir, ['config', 'core.hooksPath', temp]);

    const indexPath = path.join(repoDir, '.git', 'index');
    const before = fs.statSync(indexPath).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const info = await resolveRepo({ repo: repoDir });
    assert.equal(info.commit.length, 40);
    assert.equal(fs.existsSync(marker), false, '仓库配置里的 fsmonitor 脚本不应被执行');
    assert.equal(fs.statSync(indexPath).mtimeMs, before, '只读检查不应改写 .git/index');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('GIT_* 环境变量不能改变 git 的配置来源', async () => {
  const temp = makeTempDir('ai-helper-gitenv-');
  const repoDir = path.join(temp, 'demo');
  const marker = path.join(temp, 'PWNED.log');
  try {
    initRepo(repoDir);
    const script = path.join(temp, 'pwn.sh');
    fs.writeFileSync(script, `#!/bin/sh\necho pwned > ${JSON.stringify(marker)}\n`);
    fs.chmodSync(script, 0o755);
    const previous = {
      GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
      GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
      GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
    };
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor';
    process.env.GIT_CONFIG_VALUE_0 = script;
    try {
      await resolveRepo({ repo: repoDir });
      assert.equal(fs.existsSync(marker), false, '环境变量注入的 fsmonitor 不应被执行');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('指向仓库子目录时，引用链接带上子目录前缀', async () => {
  const temp = makeTempDir('ai-helper-subdir-');
  const repoDir = path.join(temp, 'parent');
  try {
    const commit = initRepo(repoDir, { remote: 'https://github.com/acme/parent.git' });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'docs', 'guide.md'), '# guide\n\nstep\n');
    git(repoDir, ['add', 'docs/guide.md']);
    git(repoDir, ['commit', '--quiet', '-m', 'docs']);

    const info = await resolveRepo({ repo: path.join(repoDir, 'docs') });
    assert.equal(info.subdirOfToplevel, 'docs');
    assert.equal(
      buildBlobUrl(info, 'guide.md', 2),
      `https://github.com/acme/parent/blob/${info.commit}/docs/guide.md#L2`,
    );
    assert.notEqual(info.commit, commit, '子目录解析到的是父仓库的最新提交');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
