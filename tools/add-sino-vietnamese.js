/**
 * add-sino-vietnamese.js
 * Dùng Gemini API để tự động thêm âm Hán Việt cho flashcard.
 *
 * Cách dùng:
 *   node tools/add-sino-vietnamese.js
 *   node tools/add-sino-vietnamese.js --level N5
 *   node tools/add-sino-vietnamese.js --level N5,N4
 *   node tools/add-sino-vietnamese.js --all        # xử lý lại từ đã có sinoVietnamese
 *
 * Biến môi trường:
 *   GEMINI_API_KEY  — API key của Gemini (bắt buộc)
 *
 * Lưu ý về âm Hán Việt:
 *   - Một số chữ Hán có nhiều âm HV tùy văn cảnh, ví dụ:
 *       長所 → trường sở   (長 = trường)
 *       成長 → thành trưởng (長 = trưởng)
 *   - Script yêu cầu Gemini trả âm HV theo từ ghép, không đọc từng chữ riêng lẻ.
 *   - Ưu tiên âm HV phổ biến, quen thuộc với người Việt.
 */

const fs   = require('fs');
const path = require('path');
const readline = require('readline');

// Load .env thủ công
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  fs.readFileSync(envFile, 'utf8')
    .split('\n')
    .forEach((line) => {
      const match = line.match(/^([^#=\s][^=]*)=(.*)$/);
      if (match) process.env[match[1].trim()] = match[2].trim();
    });
}

// ─── Cấu hình ────────────────────────────────────────────────────────────────

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL   = process.env.GEMINI_MODEL   || 'gemini-2.0-flash-lite';
const GEMINI_URL     = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

const CARDS_FILE = path.join(__dirname, '..', 'data', 'cards.json');

const BATCH_SIZE = 30;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function ask(rl, question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function flushCards(cards) {
  fs.writeFileSync(CARDS_FILE, JSON.stringify(cards, null, 2));
}

function parseArgs() {
  const args   = process.argv.slice(2);
  const result = { levels: null, all: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--level' && args[i + 1]) {
      result.levels = args[i + 1].toUpperCase().split(',').map((l) => l.trim());
      i++;
    } else if (args[i] === '--all') {
      result.all = true;
    }
  }
  return result;
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Kiểm tra từ có chứa kanji không (cần âm HV mới có nghĩa)
function hasKanji(word) {
  return /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/.test(word);
}

// ─── Prompt ──────────────────────────────────────────────────────────────────

function buildPrompt(cards) {
  const list = cards
    .map((c, i) =>
      `${i + 1}. id="${c.id}" word="${c.word}" phonetic="${c.phonetic}" mean="${c.mean}"`
    )
    .join('\n');

  return `Bạn là chuyên gia Hán Nôm và tiếng Nhật. Hãy cung cấp âm Hán Việt cho các từ vựng tiếng Nhật dưới đây.

Danh sách từ:
${list}

Quy tắc QUAN TRỌNG:
1. Đọc âm Hán Việt theo TOÀN BỘ từ ghép, không đọc từng chữ riêng lẻ.
   Ví dụ: 長所 → "trường sở" (長=trường), nhưng 成長 → "thành trưởng" (長=trưởng).
2. Chọn âm HV PHỔ BIẾN, QUEN THUỘC với người Việt hiện đại.
   Ví dụ: 学校 → "học hiệu" ĐÚNG hơn "học giáo"; 先生 → "tiên sinh".
3. Nếu từ KHÔNG có chữ Hán (thuần kana, katakana ngoại lai) → trả về null.
4. Viết âm HV bằng chữ thường, có dấu tiếng Việt, cách nhau bằng dấu cách.
   Ví dụ: "học sinh", "đại học", "tiên sinh", "bất động sản".
5. Với động từ có okurigana (phần kana): chỉ đọc phần kanji.
   Ví dụ: 勉強する → "miễn cưỡng" (bỏ する); 話す → "thoại" (bỏ す).

Trả về JSON array, mỗi phần tử gồm id và sinoVietnamese (string hoặc null):
[
  { "id": "<id>", "sinoVietnamese": "<âm hán việt>" },
  { "id": "<id>", "sinoVietnamese": null }
]

Chỉ trả JSON, không giải thích.`;
}

// ─── Gọi Gemini ──────────────────────────────────────────────────────────────

async function callGemini(prompt) {
  const body = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 2048,
      responseMimeType: 'application/json',
    },
  };

  const res = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`HTTP ${res.status}: ${err.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = (data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '').trim();

  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) throw new Error(`Không parse được JSON: ${text.slice(0, 200)}`);
    return JSON.parse(match[0]);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('=== Thêm âm Hán Việt bằng Gemini ===\n');

  if (!GEMINI_API_KEY) {
    console.error('Lỗi: Chưa có GEMINI_API_KEY trong .env');
    rl.close();
    process.exit(1);
  }

  const opts     = parseArgs();
  const allCards = JSON.parse(fs.readFileSync(CARDS_FILE, 'utf8'));
  const levels   = [...new Set(allCards.map((c) => c.level))].sort();

  console.log(`Tổng số từ  : ${allCards.length}`);
  console.log(`Cấp độ      : ${levels.join(', ')}`);
  console.log(`Model       : ${GEMINI_MODEL}\n`);

  // ── Chọn level ───────────────────────────────────────────────────────────
  let selectedLevels;
  if (opts.levels && opts.levels.length) {
    selectedLevels = opts.levels.filter((l) => levels.includes(l));
    if (!selectedLevels.length) {
      console.error('Không tìm thấy cấp độ hợp lệ.');
      rl.close();
      process.exit(1);
    }
    console.log(`Cấp độ (--level): ${selectedLevels.join(', ')}`);
  } else {
    const input = await ask(rl, `Chọn cấp độ (${levels.join('/')}, hoặc "all"): `);
    selectedLevels =
      input.trim().toLowerCase() === 'all'
        ? levels
        : input.toUpperCase().split(/[,\s]+/).filter((l) => levels.includes(l));
    if (!selectedLevels.length) {
      console.error('Không tìm thấy cấp độ hợp lệ.');
      rl.close();
      process.exit(1);
    }
  }

  // ── Lọc pool ─────────────────────────────────────────────────────────────
  const pool = allCards.filter((c) => selectedLevels.includes(c.level));

  // Chỉ xử lý từ có kanji (từ thuần kana không có âm HV)
  const kanjiPool = pool.filter((c) => hasKanji(c.word));
  const noKanji   = pool.length - kanjiPool.length;
  if (noKanji > 0) {
    console.log(`Bỏ qua ${noKanji} từ không có chữ Hán (kana/katakana).`);
  }

  let cards;
  if (opts.all) {
    cards = kanjiPool;
    console.log(`\nChế độ --all: xử lý lại ${cards.length} từ.`);
  } else {
    const done = kanjiPool.filter((c) => c.sinoVietnamese !== undefined).length;
    cards = kanjiPool.filter((c) => c.sinoVietnamese === undefined);
    if (done > 0) console.log(`Đã có âm HV: ${done} từ (bỏ qua).`);
    console.log(`Cần xử lý   : ${cards.length} từ`);
  }

  if (!cards.length) {
    console.log('Không có từ nào cần xử lý. Thoát.');
    rl.close();
    return;
  }

  // ── Cấu hình tốc độ ──────────────────────────────────────────────────────
  const rateInput  = await ask(rl, `\nTốc độ (req/giây, mặc định 1, mỗi batch ${BATCH_SIZE} từ): `);
  const ratePerSec = Math.max(0.1, Math.min(parseFloat(rateInput) || 1, 10));
  const delayMs    = Math.round(1000 / ratePerSec);

  const batches = chunk(cards, BATCH_SIZE);
  console.log(`\nSẽ gửi ${batches.length} batch, delay ${delayMs}ms/batch.\n`);

  const confirm = await ask(rl, 'Bắt đầu? (y/n): ');
  if (confirm.trim().toLowerCase() !== 'y') {
    console.log('Đã hủy.');
    rl.close();
    return;
  }

  // ── Ctrl+C handler ───────────────────────────────────────────────────────
  let exiting = false;
  process.on('SIGINT', () => {
    if (exiting) return;
    exiting = true;
    console.log('\n\nĐang lưu tiến độ...');
    flushCards(allCards);
    console.log(`Đã lưu vào ${CARDS_FILE}`);
    rl.close();
    process.exit(0);
  });

  let processed = 0;
  let failed    = 0;

  for (let bi = 0; bi < batches.length; bi++) {
    if (exiting) break;

    const batch = batches[bi];
    const from  = bi * BATCH_SIZE + 1;
    const to    = Math.min(from + batch.length - 1, cards.length);
    process.stdout.write(`Batch ${bi + 1}/${batches.length} (${from}–${to})... `);

    let result  = null;
    let attempt = 0;

    while (attempt < 3) {
      try {
        result = await callGemini(buildPrompt(batch));
        break;
      } catch (err) {
        attempt++;
        process.stdout.write(`\n  Lỗi lần ${attempt}/3: ${err.message}\n`);
        if (attempt < 3) await sleep(2000);
      }
    }

    if (!result) {
      console.log('THẤT BẠI — bỏ qua batch.');
      failed += batch.length;
      continue;
    }

    // ── Ghi kết quả vào allCards ──────────────────────────────────────────
    let batchOk = 0;
    for (const item of result) {
      if (!item.id) continue;

      const cardRef = allCards.find((c) => c.id === item.id);
      if (!cardRef) continue;

      // null = không có chữ Hán hoặc không có âm HV — vẫn ghi để không hỏi lại
      const value = item.sinoVietnamese;
      if (value === null || value === '') {
        cardRef.sinoVietnamese = null;
      } else if (typeof value === 'string' && value.trim()) {
        cardRef.sinoVietnamese = value.trim();
      } else {
        continue; // response lạ — bỏ qua, giữ undefined để retry sau
      }
      batchOk++;
    }

    flushCards(allCards);
    processed += batchOk;
    console.log(`✓ ${batchOk}/${batch.length} từ`);

    // In chi tiết
    for (const item of result) {
      const c   = batch.find((x) => x.id === item.id);
      const val = item.sinoVietnamese ?? '(không có)';
      if (c) {
        console.log(`  ${c.word.padEnd(10)} → ${val}`);
      }
    }

    if (bi < batches.length - 1) await sleep(delayMs);
  }

  // ── Tổng kết ─────────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(56));
  console.log('Hoàn thành!');
  console.log(`  Đã xử lý  : ${processed} từ`);
  if (failed > 0) console.log(`  Thất bại   : ${failed} từ (chạy lại để retry)`);
  console.log(`  File       : data/cards.json`);
  console.log('═'.repeat(56));

  rl.close();
}

main().catch((err) => {
  console.error('Lỗi:', err);
  process.exit(1);
});
