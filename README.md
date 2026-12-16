# rockyai

CLI AI yang ringan, cepat, dan fleksibel untuk terminal, Termux, serta automation/CI. Mendukung API bergaya OpenAI (Chat Completions, Completions, Responses), endpoint HTTP kustom, streaming SSE, dan output teks/JSON/raw. **Tanpa dependency runtime**—hanya Node.js bawaan `fetch`.

## Instalasi

Persyaratan: Node.js 18.17+ (sudah tersedia di Termux melalui paket `nodejs`).

```sh
# Dari checkout project ini, instal command rockyai secara global
npm install -g .
rockyai --help

# Setelah package dipublikasikan ke registry npm, alternatifnya:
# npm install -g rockyai-cli
# npx rockyai-cli --help
```

Atur credential melalui environment (direkomendasikan; jangan taruh key di repository):

```sh
export ROCKYAI_API_KEY="your-api-key"
# URL base API; default: https://api.openai.com/v1
export ROCKYAI_ENDPOINT="https://api.openai.com/v1"
export ROCKYAI_MODEL="gpt-4o-mini"
```

Jalankan `rockyai --help` untuk daftar opsi.

## Pemakaian

```sh
# Satu prompt, teks langsung sebagai argumen
rockyai "Jelaskan git rebase dengan singkat"

# Opsi juga dapat ditaruh sebelum prompt
rockyai --model gpt-4o-mini --system "Jawab dalam Bahasa Indonesia" "Apa itu HTTP?"

# Masuk ke mode percakapan interaktif; /clear dan /exit tersedia
rockyai chat

# Prompt panjang dari file atau stdin
rockyai --prompt "Ringkas ini:" --input artikel.txt
cat prompt.txt | rockyai --quiet

# Pilih protokol API
rockyai --api chat-completions "Halo"   # default: POST /chat/completions
rockyai --api completions "Dahulu kala" # POST /completions
rockyai --api responses "Halo"          # POST /responses

# Endpoint kompatibel OpenAI apa pun (server lokal, gateway, provider alternatif)
rockyai -e https://gateway.example/v1 -k "$MY_KEY" -m my-model "Halo"

# Endpoint berbeda / API non-OpenAI: URL bebas + body JSON bebas
rockyai request https://service.example/v2/generate \
  --method POST --header "X-Client: rockyai" \
  --body-file body.json --format json

# Bisa juga path relatif terhadap --endpoint. Melihat daftar model untuk endpoint /v1:
rockyai --endpoint https://gateway.example/v1 models
rockyai --endpoint https://gateway.example/v1 request /health --method GET
```

`--body-file` menerima object JSON. Untuk adapter OpenAI, isinya digabung dengan body standar sehingga opsi khusus provider (contoh `top_p`, `tools`, `response_format`) tetap bisa dipakai. Field standar seperti model, messages/input, stream, temperature, dan batas token dibuat oleh rockyai.

## Headless dan CI

Mode one-shot tidak membutuhkan TTY. Gunakan `--quiet` untuk hanya mencetak jawaban, `--json` untuk response API lengkap, atau `--format raw` untuk body mentah. Kegagalan menghasilkan exit code bukan nol, cocok untuk GitHub Actions dan pipeline shell.

```yaml
- name: Ask AI
  env:
    ROCKYAI_API_KEY: ${{ secrets.ROCKYAI_API_KEY }}
  run: npx --yes rockyai-cli --quiet --model gpt-4o-mini --prompt "Summarize this commit"
```

```sh
# Piping
printf 'Buat ringkasan singkat' | rockyai --quiet

# Simpan jawaban sebagai teks
rockyai --quiet "Tulis ringkasan" > summary.txt

# Simpan response JSON lengkap untuk diproses selanjutnya
rockyai --json --no-stream "Tulis ringkasan" > response.json
```

## Opsi penting

| Opsi | Fungsi |
| --- | --- |
| `-e, --endpoint URL` | Base URL API, atau URL penuh dengan `--api custom` |
| `-k, --api-key KEY` | Bearer token; utamakan `ROCKYAI_API_KEY` |
| `-m, --model NAME` | Nama model |
| `--api STYLE` | `chat-completions`, `completions`, `responses`, atau `custom` |
| `-p, --prompt TEXT` | Prompt; alternatifnya argumen posisi atau stdin |
| `-s, --system TEXT` | System prompt / instructions |
| `--input FILE` | Tambahkan isi file ke prompt; `-` berarti stdin |
| `--body-file FILE` | Field JSON tambahan untuk request |
| `--header "Name: value"` | Header tambahan; bisa diulang |
| `--format text\|json\|raw` | Format keluaran; default `text` |
| `--json` | Alias output JSON lengkap |
| `--quiet` | Jawaban saja; nyaman untuk pipe dan CI |
| `--stream` / `--no-stream` | Aktif/nonaktifkan streaming; TTY default streaming |
| `--temperature N` | Sampling temperature |
| `--max-tokens N` | Batas token output |
| `--timeout MS` | Batas waktu request; default 120000 ms |
| `--verbose` | Tampilkan method dan URL request (tanpa API key) |

Environment variables: `ROCKYAI_API_KEY`, `ROCKYAI_ENDPOINT`, `ROCKYAI_MODEL`, `ROCKYAI_API`, `ROCKYAI_TIMEOUT`, serta fallback OpenAI `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `OPENAI_MODEL`.

## Catatan kompatibilitas

- Adapter standar mengirim Bearer auth dan mengenali bentuk respons Chat Completions, Completions, serta Responses API termasuk SSE.
- Provider yang kompatibel OpenAI dapat digunakan dengan mengganti endpoint dan model. Untuk API yang struktur request/response-nya berbeda, `request` memberi kontrol penuh atas URL, method, header, body, dan format response.
- `--api custom` mengirim body dari `--body-file` apa adanya (ditambah field `prompt` jika ada) ke URL endpoint persis seperti yang diberikan. Sertakan field `model` sendiri di file body bila API memerlukannya.
- Tanpa API key, header auth tidak dikirim—berguna untuk endpoint lokal atau endpoint dengan auth header kustom.
- Tidak ada telemetry, konfigurasi tersembunyi, atau dependency runtime.

## Pengembangan

```sh
npm test
npm pack --dry-run
```

MIT License.
