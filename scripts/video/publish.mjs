/**
 * VAIZ — Publisher
 *
 * final.mp4 を GitHub Release (draft) に添付し、URL を元の Linear Issue に
 * コメントしてステータスを In Review に変更する。
 * 自動公開はしない（人間の確認を挟む）。
 *
 * 使い方: bun run scripts/video/publish.mjs
 * 環境変数: GITHUB_TOKEN (Actions が自動設定), LINEAR_API_KEY
 *           (任意) GITHUB_REPOSITORY, LINEAR_TEAM_KEY
 * 入力: out/plan.json (または out/claim.json), out/final.mp4
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectFinal } from './validate-final.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT_DIR, 'out');
const TEAM_KEY = process.env.LINEAR_TEAM_KEY || 'GEN';
const LINEAR_API = 'https://api.linear.app/graphql';

// 完了の印。plan.mjs の DELIVERED_MARKER と同じ文字列でなければならない
// （向こうはこれを見て「もう動画がある Issue」を候補から外す）。
const DELIVERED_MARKER = '<!-- vaiz:video -->';

// ═══════════════════════════════════════════════════════════════
// Linear helpers
// ═══════════════════════════════════════════════════════════════
/**
 * Linear GraphQL のレスポンス封筒。data の中身はクエリごとに変わる。
 * @typedef {{ data?: any, errors?: unknown }} LinearGqlResponse
 */

/**
 * GitHub Release。依存しているフィールドだけを型にする。
 * @typedef {{
 *   id: number,
 *   html_url: string,
 *   upload_url: string,
 *   tag_name: string
 * }} GitHubRelease
 */

/**
 * Release に添付したアセット。
 * @typedef {{ browser_download_url: string, name: string }} GitHubReleaseAsset
 */

async function gql(query, variables = {}) {
  const key = process.env.LINEAR_API_KEY;
  if (!key) throw new Error('LINEAR_API_KEY is not set');

  const res = await fetch(LINEAR_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: key },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) throw new Error(`Linear API ${res.status}: ${await res.text()}`);
  const json = /** @type {LinearGqlResponse} */ (await res.json());
  if (json.errors) throw new Error(`Linear GraphQL: ${JSON.stringify(json.errors)}`);
  return json.data;
}

// ═══════════════════════════════════════════════════════════════
// Linear に動画ファイル本体をアップロード
//
// draft release は書き込み権限のある人にしか見えず、Tags にも出ない。
// リンクだけ渡しても踏めないことがあるので、実体を Linear にも置いて
// Issue 上でそのまま再生できるようにする。
//
// 3 段構え:
//   1. fileUpload ミューテーションで署名付き URL を発行
//   2. その URL に PUT で生バイトを送る (Google Cloud Storage 直送)
//   3. attachmentCreate で assetUrl を Issue に紐付ける
//
// 署名付き URL の有効期限は 60 秒。発行と PUT の間に他の API 呼び出しを
// 挟むと期限切れになるので、この関数の中で一気にやりきる。
// ═══════════════════════════════════════════════════════════════
async function uploadFileToLinear(filePath, fileName, contentType) {
  const bytes = await fs.readFile(filePath);

  console.log(`Uploading ${fileName} to Linear (${(bytes.length / 1024 / 1024).toFixed(1)}MB)...`);

  const data = await gql(
    `mutation($contentType: String!, $filename: String!, $size: Int!) {
      fileUpload(contentType: $contentType, filename: $filename, size: $size) {
        success
        uploadFile {
          assetUrl
          uploadUrl
          headers { key value }
        }
      }
    }`,
    { contentType, filename: fileName, size: bytes.length },
  );

  const uploadFile = data.fileUpload?.uploadFile;
  if (!data.fileUpload?.success || !uploadFile) {
    throw new Error('Linear fileUpload did not return an upload target');
  }

  // 署名対象のヘッダを 1 つでも欠くと 403 になるので、返ってきたものは
  // そのまま全部付けて送る。
  // ここで素のオブジェクトを使うと 'Content-Type' と 'content-type' が
  // 別キーになり content-type が二重に飛ぶ。Headers なら正規化される。
  const headers = new Headers();
  headers.set('Content-Type', contentType);
  for (const h of uploadFile.headers || []) headers.set(h.key, h.value);

  const res = await fetch(uploadFile.uploadUrl, { method: 'PUT', headers, body: bytes });
  if (!res.ok) {
    throw new Error(`Linear upload PUT ${res.status}: ${(await res.text()).substring(0, 300)}`);
  }

  console.log(`Uploaded to Linear: ${uploadFile.assetUrl}`);
  return uploadFile.assetUrl;
}

/** アップロード済みの assetUrl を Issue の添付として登録する */
async function attachToLinear(issueId, assetUrl, title, subtitle) {
  await gql(
    `mutation($issueId: String!, $url: String!, $title: String!, $subtitle: String) {
      attachmentCreate(input: {
        issueId: $issueId, url: $url, title: $title, subtitle: $subtitle
      }) { success }
    }`,
    { issueId, url: assetUrl, title, subtitle: subtitle || null },
  );
  console.log('Attached to Linear issue.');
}

// ═══════════════════════════════════════════════════════════════
// GitHub Release 作成
// ═══════════════════════════════════════════════════════════════
function ghHeaders(token, extra = {}) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
}

/** タグが衝突したら -2, -3 … と後ろに付けて確保する */
async function createRelease(apiBase, token, baseTag, title) {
  for (let n = 1; n <= 20; n++) {
    const tag = n === 1 ? baseTag : `${baseTag}-${n}`;
    const res = await fetch(`${apiBase}/releases`, {
      method: 'POST',
      headers: ghHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        tag_name: tag,
        name: title,
        draft: true, // 人間が確認するまで公開しない
        generate_release_notes: false,
      }),
    });

    if (res.ok) {
      const release = /** @type {GitHubRelease} */ (await res.json());
      console.log(`Release created: ${release.html_url} (draft, tag=${tag})`);
      return release;
    }

    const body = await res.text();
    if (res.status === 422 && body.includes('already_exists')) {
      console.log(`Tag ${tag} already exists, trying next...`);
      continue;
    }
    throw new Error(`GitHub Release API ${res.status}: ${body.substring(0, 400)}`);
  }
  throw new Error(`Could not find a free release tag starting from ${baseTag}`);
}

async function uploadAsset(release, token, filePath, fileName) {
  console.log(`Uploading ${fileName}...`);
  const fileBuffer = await fs.readFile(filePath);
  const uploadUrl = release.upload_url.replace(
    /\{\?[^}]*\}$/,
    `?name=${encodeURIComponent(fileName)}`,
  );

  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: ghHeaders(token, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileBuffer.length),
    }),
    body: fileBuffer,
  });

  if (!res.ok) {
    throw new Error(`Asset upload ${res.status}: ${(await res.text()).substring(0, 400)}`);
  }

  const asset = /** @type {GitHubReleaseAsset} */ (await res.json());
  console.log(`Asset uploaded: ${asset.browser_download_url}`);
  return asset;
}

// ═══════════════════════════════════════════════════════════════
// Linear Issue にコメント + In Review へ
// ═══════════════════════════════════════════════════════════════
async function reportToLinear(issueId, comment) {
  const data = await gql(
    `query($key: String!) {
      teams(filter: { key: { eq: $key } }, first: 1) {
        nodes { states { nodes { id name } } }
      }
    }`,
    { key: TEAM_KEY },
  );

  const states = data.teams.nodes[0]?.states.nodes;
  const reviewState = states?.find((s) => s.name === 'In Review');

  await gql(
    `mutation($id: String!, $body: String!) {
      commentCreate(input: { issueId: $id, body: $body }) { success }
    }`,
    { id: issueId, body: comment },
  );

  // コメントは通ったのに state 名が違うだけで落とすのはもったいないので警告に留める
  if (!reviewState) {
    console.warn(`WARNING: "In Review" state not found in team ${TEAM_KEY}. Comment posted only.`);
    return;
  }

  await gql(
    `mutation($id: String!, $stateId: String!) {
      issueUpdate(id: $id, input: { stateId: $stateId }) { success }
    }`,
    { id: issueId, stateId: reviewState.id },
  );
  console.log('Linear issue updated → In Review');
}

// ═══════════════════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════════════════
/**
 * 任意の JSON を読む。無ければ null。
 * qa.json も manifest.json も «あれば使う» 付加情報なので、
 * 読めないことを理由に公開を止めない。
 */
async function readJsonIfExists(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8'));
  } catch {
    return null;
  }
}

function privateLink(file, name) {
  const url = execFileSync('python', [path.join(__dirname, 'r2_video.py'), file, name], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000,
  }).trim();
  const parsed = new URL(url);
  if (parsed.origin !== 'https://' + process.env.CF_ACCOUNT_ID + '.r2.cloudflarestorage.com' ||
      !parsed.searchParams.has('X-Amz-Signature')) throw new Error('Unexpected R2 URL');
  const until = new Date(Date.now() + 604799000).toLocaleString('ja-JP', { timeZone: 'Asia/Kuala_Lumpur' });
  return '[元画質のMP4をダウンロード](' + url + ')  \n有効期限は ' + until + '（マレーシア時間）です。リンクを知っている人は閲覧できます。';
}

async function main() {
  console.log('=== VAIZ Publisher ===');

  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error('GITHUB_TOKEN is not set');

  const plan = JSON.parse(await fs.readFile(path.join(OUT_DIR, 'plan.json'), 'utf-8'));
  const finalPath = path.join(OUT_DIR, 'final.mp4');

  try {
    await fs.access(finalPath);
  } catch {
    throw new Error('final.mp4 not found. Run render.mjs first.');
  }

  // Fail before any API call or draft Release creation if the render violates the contract.
  inspectFinal(finalPath);
  const { execFileSync } = await import('node:child_process');
  execFileSync('node', ['security/release-check.mjs', finalPath], { stdio: 'inherit' });

  const issueId = plan._issue?.id;
  const identifier = plan._issue?.identifier || 'unknown';
  if (!issueId) throw new Error('No issue ID in plan.json');

  const repo = process.env.GITHUB_REPOSITORY || 'gentaron/VAIZ';
  const apiBase = `https://api.github.com/repos/${repo}`;
  const date = new Date().toISOString().split('T')[0];

  // タグは Issue 識別子込みにして、同じ日に複数回回しても衝突しにくくする
  const baseTag = `video-${date}-${identifier}`;
  const releaseName = `${plan.title} (${identifier} / ${date})`;
  const fileName = `${identifier}-${date}.mp4`;

  const release = await createRelease(apiBase, token, baseTag, releaseName);
  const asset = await uploadAsset(release, token, finalPath, fileName);

  let download;
  try {
    download = privateLink(finalPath, fileName);
    console.log('R2 signed download verified');
  } catch {
    console.warn('::warning::R2 unavailable. Using backup delivery.');
    if ((await fs.stat(finalPath)).size <= 9_500_000) {
      try {
        const url = await uploadFileToLinear(finalPath, fileName, 'video/mp4');
        download = '[' + fileName + '](' + url + ')';
        await attachToLinear(issueId, url, plan.title || fileName, date);
      } catch { console.warn('Linear attachment unavailable'); }
    }
    download ||= 'R2リンクを発行できませんでした。GitHubにログインして下の下書きから取得してください。';
  }

  const sizeMb = ((await fs.stat(finalPath)).size / 1024 / 1024).toFixed(1);

  // 品質ゲート (qa.mjs) と画像生成 (images.mjs) が残した記録を拾う。
  // 無くても公開はできるので、読めなければ黙って省く。
  const qa = await readJsonIfExists(path.join(OUT_DIR, 'qa.json'));
  const manifest = await readJsonIfExists(path.join(OUT_DIR, 'img', 'manifest.json'));
  const specLine = [
    qa?.measurements && `${qa.measurements.width}x${qa.measurements.height}`,
    qa?.measurements?.duration && `${qa.measurements.duration.toFixed(1)}s`,
    qa?.measurements?.lufs != null && `${qa.measurements.lufs.toFixed(1)} LUFS`,
    `${sizeMb}MB`,
  ]
    .filter(Boolean)
    .join(' · ');

  const comment = [
    // plan.mjs はこの印を「動画は届いた」の唯一の根拠にする。
    // state は上流のワークフローにも Linear の GitHub 連携にも書き換えられるが、
    // このコメントを書くのは VAIZ だけなので、完了判定はここに置く。
    DELIVERED_MARKER,
    '動画を生成しました。内容を確認してから公開してください。',
    '',
    `**${plan.title}**`,
    `フック: ${plan.hook}`,
    `シーン数: ${plan.scenes.length} / ${specLine}`,
    manifest ? `画: ${manifest.model.split('/').pop()} · ${manifest.style}` : null,
    qa
      ? `品質ゲート: ${qa.pass ? '合格' : '不合格'}` +
        (qa.warnings > 0 ? `（警告 ${qa.warnings} 件）` : '')
      : null,
    ...(qa?.warnings > 0
      ? qa.findings.filter((f) => f.level === 'warn').map((f) => `  - ${f.check}: ${f.detail}`)
      : []),
    '',
    download,
    '',
    `[予備の原本（GitHubの編集権限が必要）](${release.html_url})`,
    '',
    `ハッシュタグ: ${plan.hashtags?.join(' ') || '—'}`,
    '',

  ]
    .filter((line) => line !== null)
    .join('\n');

  await reportToLinear(issueId, comment).catch(() => {
    throw new Error('Linear reporting failed. Check issue before retrying.');
  });

  console.log('\n=== Published ===');
  console.log(`Release: ${release.html_url}`);
  console.log(`Download: ${asset.browser_download_url}`);

}

// エントリポイントとして実行されたときだけ公開処理を走らせる。
// import しただけで GitHub Release を作らないようにするため。
async function resend() {
  const name = process.env.VIDEO_FILE || '';
  const match = /^(GEN-\d+)-\d{4}-\d{2}-\d{2}\.mp4$/.exec(name);
  if (!match) throw new Error('Invalid asset name');
  const data = await gql('query($id: String!) { issue(id: $id) { id identifier } }', { id: match[1] });
  if (data.issue.identifier !== match[1]) throw new Error('Issue mismatch');
  const body = privateLink(path.join(OUT_DIR, 'final.mp4'), name);
  const result = await gql('mutation($id: String!, $body: String!) { commentCreate(input: {issueId: $id, body: $body}) { success } }',
    { id: data.issue.id, body });
  if (!result.commentCreate.success) throw new Error('Comment failed');
  console.log('Verified link posted to ' + match[1]);
}

if (import.meta.main && process.argv[2] === '--resend') {
  resend().catch(() => { console.error('R2 delivery failed'); process.exit(1); });
} else if (import.meta.main) {
  main().catch((err) => {
    console.error('Fatal:', err.message || err);
    process.exit(1);
  });
}

export { DELIVERED_MARKER, ghHeaders };
