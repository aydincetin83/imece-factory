# Imece Factory

GitHub Issue'larını yapay zekâ ajanlarına yaptıran, kendi bilgisayarınızda çalışan bir yazılım fabrikası.
Siz işi yazarsınız; ajanlar analiz eder, kodlar, test eder, inceler ve merge eder. Canlıya çıkışı siz onaylarsınız.

```
Issue → Analiz → Test yazımı → Geliştirme → Test → Kod review → Güvenlik → Belge → PR → Merge → [onayınız] → Canlı
```

## Yetenekler

| Yetenek | Ne yapar? |
|---|---|
| Ekrandan yönetim | Proje ekleme, komutlar, kurallar ve ajanlar ekrandan ayarlanır; dosya düzenlemek gerekmez. |
| Görev panosu | GitHub Issue'larını panoda gösterir; her işin aşamasını, ajanını ve maliyetini izlersiniz. |
| Otomatik kuyruk | İşleri öncelik sırasıyla (P0 → P3) kendisi başlatır. İsterseniz elle başlatırsınız. |
| Paralel çalışma | Birden çok işi aynı anda yürütür; her iş kendi klasöründe ve dalında çalışır. |
| Bağımlılık | Issue'ya `Bağımlı: #12` yazılırsa iş, #12 bitmeden başlamaz. |
| İş açma kuralları | Projenize bir skill ekler; yapay zekâya iş açtırdığınızda işler doğru bölünür ve bağlanır. |
| Ajan seçimi | Her aşamaya ayrı model atanır (Claude veya Gemini). |
| Çapraz kontrol | Kodu, yazandan farklı bir model inceler. |
| Önce test | Bir ajan testleri yazar, başka bir ajan kodu. Geliştirici bu testleri değiştiremez. |
| Güvenlik | Eklenen kodda parola ve anahtar arar; riskli işleri güvenlik ajanına inceletir. |
| Karar sorma | Belirsiz konuları size sorar. İsterseniz kritik olmayanlara kendisi karar verir. |
| Kendini toparlama | Ağ hatası, kullanım limiti veya yeniden başlatma sonrası kaldığı aşamadan sürer. |
| Maliyet sınırı | İş başına bütçe ve deneme sınırı vardır; aşılınca durur ve size haber verir. |
| Tek tıkla yayın | Biriken işleri tek kartta toplar, onayınızla canlıya alır ve sağlık kontrolü yapar. |
| İnsan işleri | `needs-human` etiketli işler ajana verilmez, panoda sizi bekler. |

## Kurulum

### 1. Gerekli programlar

| Program | Ne için | Nasıl |
|---|---|---|
| Node.js 22.13+ | Factory'yi çalıştırır | [nodejs.org](https://nodejs.org) |
| Git | Kodu yönetir | [git-scm.com](https://git-scm.com) |
| GitHub CLI | Issue ve PR işlemleri | [cli.github.com](https://cli.github.com), sonra `gh auth login` |
| Claude Code | Ajanları çalıştırır | `npm install -g @anthropic-ai/claude-code`, sonra `claude` ile giriş |
| Gemini CLI (isteğe bağlı) | İkinci model olarak inceler | `npm install -g @google/gemini-cli`, sonra `gemini` ile giriş |
| Podman (isteğe bağlı) | Testler için geçici veritabanı açar | [podman.io](https://podman.io) |

macOS'ta denenmiştir.

### 2. Factory'yi başlatın

```bash
cd ~
git clone https://github.com/aydincetin83/imece-factory.git
cd imece-factory
npm install
npm start
```

Tarayıcıda http://127.0.0.1:4400 adresini açın. Bu terminal açık kaldığı sürece factory çalışır.

Buradan sonra her şey ekrandan yapılır.

### 3. Projenizi ekleyin

1. **Ayarlar** sayfasını açın.
2. **Proje ekle** bölümüne projenizin klasörünü ve test komutlarını yazıp **Projeyi ekle** düğmesine basın. Proje GitHub'daki bir depoya bağlı olmalı.
3. **GitHub etiketlerini kur** düğmesine basın.

### 4. İlk işi verin

1. **Yeni iş** sayfasından bir iş açın.
2. **Pano**da işin üstündeki **Başlat** düğmesine basın.

Ajanlar size bir şey sorarsa ya da yayın onayı gerekirse **Onaylar** sayfasında görürsünüz.

### 5. İşleri yapay zekâya açtırın (isteğe bağlı)

Proje eklenince factory projenize kısa bir kural dosyası koyar: `.claude/skills/imece-is-ac/SKILL.md`.
Projenizde Claude Code'a "şu özelliği işlere böl ve aç" dediğinizde bu kurallara göre işleri böler, birbirine bağlar ve açmadan önce size gösterir.

- Projede `AGENTS.md` ya da `GEMINI.md` varsa, diğer araçlar için oraya da bir not eklenir.
- Ekibinizin de kullanması için dosyayı commit edin. İsterseniz kuralları kendinize göre değiştirin; factory üzerine yazmaz.

## Canlıya çıkış

Factory projenizi nasıl yayınlayacağınızı bilmez; komutu siz tanıtırsınız. Yayını zaten bir betikle, bir skill'in içindeki betikle
ya da barındırma aracınızın komutuyla yapıyorsanız onu yazmanız yeterlidir. Tanıtmazsanız işler merge ile biter.

**Ayarlar → Canlıya çıkış** bölümünde **Bu projeyi canlıya al** kutusunu işaretleyip alanları doldurun:

| Alan | Gerekli mi? | Örnek |
|---|---|---|
| Yayın komutu | Evet | `bash scripts/deploy.sh {{ref}}` |
| Sağlık kontrolü | Önerilir | `curl -fsS https://example.com/health` |
| Canlıdaki sürümü yazdıran komut | Önerilir | `curl -fsS https://example.com/version` |
| Geri alma komutu | Hayır | `bash scripts/rollback.sh` |

- `{{ref}}`, yayınlanacak commit numarasıdır; factory kendisi doldurur.
- Yayın komutu başarılı olunca `0` koduyla bitmeli, soru sormamalıdır.
- Komut sizin bilgisayarınızda çalışır; SSH anahtarı gibi erişimleriniz hazır olmalıdır.

İşler merge oldukça **Onaylar** sayfasındaki kartta birikir. **Canlıya al** düğmesine bastığınızda yayın başlar.

## Profiller

**Ayarlar** sayfasındaki profil, kontrolün ne kadar sıkı olacağını belirler.

| Kontrol | Hafif | Standart | Sıkı |
|---|---|---|---|
| Test, kod review, parola/anahtar taraması | ✓ | ✓ | ✓ |
| Ayrı test yazarı | – | düşük riskli işler hariç | ✓ |
| Güvenlik ajanı | – | riskli işlerde | ✓ |
| Hedefli testler, merge öncesi son kontrol | – | ✓ | ✓ |

## Ayarlar nerede saklanır?

| Dosya | Ne içerir |
|---|---|
| `factory.yaml` (projenizde) | Projenin komutları ve kuralları. Ekran yazar; isterseniz commit edip ekibinizle paylaşabilirsiniz. |
| `~/.ai-factory/` | Bağlı projeler, ajanlar, iş geçmişi ve loglar |

## Bilmeniz gerekenler

- Ajanlar bilgisayarınızda komut çalıştırır ve tam bir sandbox yoktur; yalnız güvendiğiniz depolarda ve Issue'larda kullanın.
- `git push`, `gh`, `ssh`, `curl` gibi komutlar Claude'da engellenir; Gemini'ye yalnız talimat olarak verilir.
- Ekran yalnız kendi bilgisayarınızdan açılır, parola sormaz.
- Ajan kullanımı kendi Claude ve Gemini hesabınızdan harcanır.
- Gerçek parolaları ayarlara yazmayın; ayarlar projenizdeki `factory.yaml` dosyasında durur.

## Geliştirme

```bash
npm run dev         # geliştirme modu
npm run typecheck   # tip kontrolü
npm test            # testler
```

## Lisans

[MIT](LICENSE)
