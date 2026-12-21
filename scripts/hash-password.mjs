// 生成登录密码的 PBKDF2-SHA256 哈希（Workers WebCrypto 上限 100000 次迭代）。
// 用法：
//   ESSAYMASTER_ADMIN_PASSWORD='你的密码' node scripts/hash-password.mjs
//   或：node scripts/hash-password.mjs   （交互输入，不回显）
// 输出可直接用于：wrangler secret put ADMIN_PASSWORD_HASH
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

const ITERATIONS = 100_000;

function hash(password) {
  const salt = randomBytes(16);
  const derived = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
  return `pbkdf2$sha256$${ITERATIONS}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function readHidden(prompt) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  rl._writeToOutput = (s) => {
    if (s.startsWith(prompt)) rl.output.write(prompt);
  };
  const answer = await new Promise((resolve) => rl.question(prompt, resolve));
  rl.close();
  process.stderr.write('\n');
  return answer;
}

const password = process.env.ESSAYMASTER_ADMIN_PASSWORD ?? (await readHidden('密码: '));
if (!password || password.length < 8) {
  console.error('密码至少 8 位');
  process.exit(1);
}
process.stdout.write(hash(password));
