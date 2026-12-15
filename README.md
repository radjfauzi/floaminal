# Floaminal

Floaminal adalah singkatan dari *Floating Agent Terminal*. Terminal melayang (always-on-top) untuk Windows 10 2004+ / Windows 11 yang **tidak ikut tertangkap saat share screen / screenshot**. Secara default langsung menjalankan `claude` (Claude Code, pakai login subscription Anda).

## Tab, agent, dan dua tampilan

Setiap **tab** adalah satu percakapan dengan sebuah agent, atau satu terminal biasa. Tab baru lewat tombol **＋** di bar tab (atau `Ctrl+Shift+T`, atau tray → *New tab*), yang membuka **pemilih tab baru**:

- **Kotak cari** (sudah fokus): ketik untuk menyaring. Dengan teks, hasilnya dikelompokkan: *Open tabs* (pindah ke tab yang sudah terbuka), *Agents & terminals*, dan *Conversations* (riwayat percakapan yang cocok dengan judul atau pesan pertamanya). `↑`/`↓` memilih, `Enter` membuka, `Esc` menutup.
- **Profil terminal** (PowerShell, Command Prompt, dan profil lain dari `terminalProfiles`): tab shell biasa.
- **Agent yang terpasang** (Claude Code, Antigravity; dideteksi dari PATH, jadi yang tidak ada tidak muncul), masing-masing dengan pilihan **Chat** atau **Terminal**. Agent lain yang hanya bisa dibuka sebagai Terminal (Codex, Gemini CLI, Copilot CLI, dst.) ikut muncul jika terpasang.
- **Recent**: 5 percakapan terbaru di folder yang dipilih (semua agent). Klik salah satu untuk melanjutkannya di Chat. Jika percakapan itu sudah terbuka di sebuah tab, tab itu yang diaktifkan (satu percakapan tidak pernah dipegang dua proses).
- **Header folder**: nama folder tempat tab baru dimulai (path lengkap di tooltip). Klik untuk memilih folder lain; daftar Recent ikut berganti. Default-nya folder tab yang sedang aktif, jadi tab baru mewarisi folder tab aktif; tanpa tab aktif dipakai `cwd`.
- **Agent settings…** di footer: lihat bagian Konfigurasi.

Setiap tab dari pemilih menyimpan foldernya. Nama tab menjadi `<nama> · <folder>` bila foldernya berbeda dari `cwd` (mis. `PowerShell · my-project`), dan folder itu diingat saat aplikasi dibuka lagi.

Tab agent bisa ditampilkan sebagai **Chat** atau **Terminal** (tombol *Chat / Term* di title bar, `` Ctrl+` ``, double-click tab, atau klik kanan tab). **Percakapannya tetap sama**: saat berpindah, proses yang satu ditutup lalu proses lain melanjutkan sesi yang sama (Claude: `--resume <id>`, Antigravity: `agy --conversation <id>` / ACP `session/load`). Di Chat, riwayat sebelumnya ditampilkan lagi, termasuk yang terjadi di Terminal. Berpindah butuh 1–3 detik untuk menjalankan prosesnya.

Tab dan percakapannya diingat: saat aplikasi dibuka lagi, setiap tab melanjutkan percakapannya.

### Chat

Chat berjalan di atas CLI resmi masing-masing agent (Claude Code headless stream-json; Antigravity lewat `agy acp`), jadi login akun masing-masing yang dipakai, tanpa API key. `■` atau `Esc` menghentikan agent; `Ctrl+N`, tombol pensil di title bar, atau klik kanan tab (*New conversation*) memulai percakapan baru di tab itu. Skill, plugin, subagent, dan MCP dimuat sama seperti CLI agent itu di terminal (dari folder user dan dari project di folder tab).

**Kotak pesan** (footer di bawahnya berisi kontrol chat):

- **Mode izin**: klik chip di footer untuk membuka menu (ikon per mode, mode aktif bertanda titik; buka dengan `Enter`/`Spasi` pada chip, pilih dengan `↑`/`↓` + `Enter`, `Esc` menutup). Claude: *Ask for approval*, *Accept edits*, *Plan*, *Approve for me* (nonaktif jika model tidak mendukung), dan *Full access* (kuning: tidak pernah meminta persetujuan). `Shift+Tab` di kolom prompt tetap memutar mode berikutnya, tetapi tidak pernah masuk ke *Full access* (hanya lewat menu). Antigravity menampilkan mode yang dilaporkan agy. Diingat per tab dan ikut dibawa saat pindah ke Terminal.
- **Model** dan **effort**: berlaku langsung dan diingat untuk percakapan berikutnya dengan agent itu. Untuk Claude, `/model x` / `/effort x` yang diketik juga bisa (hanya untuk sesi itu; pilihan di footer ikut menyesuaikan).
- **Meter konteks** (lingkaran + persen): perkiraan isi context window dari respons terakhir; muncul setelah giliran pertama.
- Ketik `/` untuk daftar command dan skill milik sesi itu (`↑`/`↓` pilih, `Tab` lengkapi, `Enter` kirim). Command bertanda *Term only* hanya berfungsi di Terminal.
- Ketik `@` untuk menyebut file di folder tab (pencarian fuzzy, `↑`/`↓`, `Tab`/`Enter` menyisipkan). Di repo git, file yang di-ignore tidak ditawarkan.
- **Lampiran**: tombol klip di footer, atau seret file ke jendela chat. File muncul sebagai chip dan dilampirkan sebagai path (`@path`) saat dikirim.
- **Tempel panjang** (lebih dari 30 baris atau 2.000 karakter) menjadi chip `Pasted text #n`: klik untuk melihat isinya, `✕` untuk menghapus; teks lengkapnya terkirim saat Enter.
- **Tempel gambar** (`Ctrl+V`) menjadi chip `Image #n` dengan thumbnail. Pesan boleh berisi gambar saja. Lihat `inlineImages` di Konfigurasi.

**Antrean pesan**: selama agent bekerja, `Enter` memasukkan pesan ke antrean di atas kotak pesan (klik untuk edit, seret untuk mengurutkan, `✕` untuk membuang, *Clear all*). Pesan terkirim otomatis satu per satu setelah giliran selesai; setelah Stop atau error antrean ditahan sampai Anda menekan *Send next*. **`Ctrl+Enter` mengarahkan (steer)**: pesan langsung masuk ke giliran yang sedang berjalan (hanya Claude; di Antigravity `Ctrl+Enter` sama dengan antre).

**Transkrip**:

- Jawaban dirender sebagai markdown. Code block punya tombol *Copy code* dan *Wrap lines*.
- Tool call dikelompokkan per jenis ("Reading 4 files, running 2 commands…"), buka untuk melihat tiap panggilan. Output panjang dipotong dengan tombol *Show full output*.
- Edit file tampil sebagai **diff** (tombol *Copy diff*, *Show all* untuk diff panjang).
- **Reasoning** (pikiran agent) tampil sebagai blok terlipat dengan pratinjau baris terakhir.
- **Panel todo** di atas kotak pesan menampilkan daftar tugas agent ("N of M tasks completed" dan tugas yang sedang dikerjakan).
- **Kartu pertanyaan**: bila agent bertanya dengan pilihan (Claude `AskUserQuestion`), jawab dengan memilih opsi atau mengetik jawaban sendiri.
- **Subagent** tampil sebagai baris terlipat dengan tool-nya di dalam.
- Permintaan izin muncul sebagai kartu dengan tombol (*Allow / Deny*, dst.).

**Aksi pesan** (muncul saat kursor di atas pesan):

- **Copy**: salin pesan (sumber markdown).
- **Fork** (pesan agent): membuka tab baru berisi salinan percakapan sampai jawaban itu; percakapan asli tidak berubah. Claude: bisa dari jawaban mana pun. Antigravity: hanya dari jawaban terakhir.
- **Rewind** (pesan Anda, hanya Claude): percakapan dipotong tepat sebelum pesan itu, dan pesan (beserta gambarnya) dikembalikan ke kotak pesan untuk diedit lalu dikirim ulang. **File di disk tidak dikembalikan.** Tidak tersedia saat agent bekerja atau saat antrean berisi pesan. Selama rewind belum diikuti pesan baru, pindah ke Terminal ditolak.

**Find in chat** (`Ctrl+F`): cari di teks percakapan (`Enter` / `Shift+Enter` berikutnya / sebelumnya, `Esc` menutup). Tool call yang terlipat tidak ikut dicari. **Jump to latest**: tombol melayang muncul bila Anda menggulir ke atas (ada penanda *New* bila ada isi baru).

Pertama kali sebuah agent dibuka di Terminal pada folder yang belum pernah dipakai, CLI-nya bisa menanyakan apakah folder itu dipercaya (*trust*); jawab sekali di Terminal.

## Membuka di folder project

- **Klik kanan di Explorer → *Open in Floaminal*** (pada folder, atau area kosong di dalam folder). Aktifkan dulu lewat tray → *Add "Open in Floaminal" to Explorer*. Di Windows 11, menu ini ada di *Show more options* (atau `Shift`+klik kanan).
- **Command line**: `"Floaminal.exe" "C:\path\project"`.

Keduanya menampilkan jendela dengan **pemilih tab baru** yang sudah diarahkan ke folder itu (juga saat aplikasi sudah berjalan). Tidak ada tab yang dibuat sampai Anda memilih (Chat · Claude, PowerShell, dst.); `Esc` membatalkan.

## Instalasi (untuk pengguna)

Jalankan `Floaminal-Setup-<versi>.exe`. Tidak perlu Node.js. Yang dibutuhkan hanya Claude Code (`claude`) yang sudah terpasang dan login dengan akun masing-masing. Antigravity CLI (`agy`) opsional.

Installer belum ditandatangani (unsigned), jadi Windows SmartScreen mungkin menampilkan peringatan: klik **More info → Run anyway**.

## Menjalankan dari source (developer)

- Double-click `launch.vbs` (tanpa jendela console), atau
- `npm start` dari folder ini.

## Membuat installer

```
npm install
npm run dist
```

Hasilnya ada di `dist\Floaminal-Setup-<versi>.exe`. Naikkan `version` di `package.json` untuk rilis baru.

Aplikasi berjalan di system tray. Menjalankan lagi saat sudah terbuka hanya akan memunculkan jendelanya.

## Shortcut

| Shortcut | Fungsi |
|---|---|
| `Ctrl+Shift+Space` | Tampilkan / sembunyikan (global) |
| `` Ctrl+` `` / double-click tab | Percakapan yang sama: Chat ↔ Terminal |
| `Ctrl+Shift+T` / `＋` | Pemilih tab baru (agent, terminal, percakapan terbaru) |
| `Ctrl+Shift+W` / klik tengah | Tutup tab |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Tab berikutnya / sebelumnya |
| `Ctrl+1` … `Ctrl+9` | Ke tab ke-n |
| `F1` atau tombol `?` | Tampilkan daftar hotkey di dalam aplikasi |
| `Enter` / `Shift+Enter` (Chat) | Kirim (antre bila agent bekerja) / baris baru |
| `Ctrl+Enter` (Chat) | Steer: kirim ke giliran yang sedang berjalan (Claude) |
| `Esc` (Chat) | Hentikan agent yang sedang bekerja (menutup menu / find bar lebih dulu) |
| `Ctrl+F` (Chat) | Find in chat |
| `Ctrl+N` (Chat) | Percakapan baru di tab ini |
| `Shift+Tab` (Chat) | Mode izin berikutnya (tanpa Full access) |
| `/` (Chat) | Daftar command & skill |
| `@` (Chat) | Sebut file di folder tab |
| `Ctrl+Shift+↑ / ↓` | Opacity naik / turun |
| `Ctrl+C` (ada seleksi) / `Ctrl+Shift+C` (Terminal) | Copy |
| `Ctrl+V` / `Ctrl+Shift+V` (Terminal) | Paste |
| Klik kanan (Terminal) | Copy jika ada seleksi, selain itu paste |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | Ukuran font (Chat dan Terminal) |

Jendela selalu muncul vertikal di kanan bawah layar (di atas taskbar). Tombol `✕` menutup aplikasi sepenuhnya; `—` hanya menyembunyikan.

## Konfigurasi

File: `%APPDATA%\Floaminal\config.json` (bisa dibuka dari menu tray → *Open config file*). Restart aplikasi setelah mengubah. Command, model, effort, mode tiap agent dan `terminalProfiles` lebih mudah diatur lewat panel **Agent settings…** (footer pemilih tab baru atau tray; `Ctrl+Enter` menyimpan, `Esc` menutup; setelah tersimpan tanpa peringatan panel menutup sendiri); perubahannya langsung berlaku untuk tab dan percakapan baru, tanpa restart (chat yang sedang berjalan tetap memakai nilai lamanya). Command yang tidak ditemukan di PATH ditandai tetapi tetap bisa disimpan (panel tetap terbuka dengan peringatannya).

- `shortcut` — shortcut global (format Electron accelerator)
- `hideFromCapture` — sembunyikan dari share screen (bisa di-toggle dari title bar / tray)
- `monochrome` — teks terminal polos putih tanpa warna (default `false`). Paling mudah diganti dari menu tray → *Monochrome*; terminal yang terbuka langsung dimulai ulang (terminal agent melanjutkan percakapannya, shell biasa mulai baru).
- `startWithWindows` — jalankan otomatis saat login Windows (default `false`; bisa di-toggle dari tray → *Start with Windows*)
- `explorerMenu` — menu klik kanan *Open in Floaminal* di Explorer (default `false`; toggle dari tray). Menunjuk ke exe yang sedang dipakai saat diaktifkan (versi terinstal atau `launch.vbs`).
- `terminalProfiles` — profil terminal di pemilih tab baru: `[{ "name": "PowerShell", "command": "" }, { "name": "Command Prompt", "shell": "cmd.exe", "shellArgs": [], "command": "" }]`. `command` dijalankan saat start (kosong = shell biasa); `shell`/`shellArgs` opsional. Contoh: `{ "name": "Codex", "command": "codex" }`.
- `startupTabs` — tab yang dibuka saat belum ada tab tersimpan (default `[{ "agent": "claude", "view": "chat" }]`). Tab yang sedang terbuka disimpan di `%APPDATA%\Floaminal\tabs.json`.
- Claude Code: `claudeCommand` (default `claude`; boleh path lengkap ke `claude.exe`/`claude.cmd`), `chatModel` (mis. `"opus"`, kosong = default), `chatEffort` (`low`…`max`, kosong = default model), `chatPermissionMode` (mode awal percakapan baru: `default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`)
- Gambar: tempel (Ctrl+V) gambar di kotak pesan untuk melampirkannya (chip "Image #n"). `inlineImages` (default `true`): gambar dikirim langsung ke agen; `false` = disimpan sebagai file sementara (`%TEMP%\floaminal-images`, dihapus setelah 24 jam) dan dilampirkan sebagai path
- `agentCommands` — path/command agent yang hanya Terminal, mis. `{ "codex": "C:\\tools\\codex.cmd" }` (kosong = dicari di PATH)
- Antigravity: `agyCommand` (default `agy`), `agyModel` (mis. `"gemini-4-neon"`), `agyEffort` (thinking level), `agyMode` (`default`, `accept-edits`, `auto`, `plan`)
- `shell`, `shellArgs`, `cwd`, `fontFamily`, `fontSize`, `opacity`, `alwaysOnTop`, `skipTaskbar`

## Catatan

Penyembunyian memakai `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`. Bekerja untuk Zoom, Teams, Meet, OBS, Snipping Tool, dll., tetapi tidak dijamin untuk semua alat capture, dan tentu tidak terhadap kamera yang diarahkan ke layar.
