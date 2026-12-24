---
name: imece-is-ac
description: Bu projede yeni iş, görev, Issue, hata kaydı ya da özellik isteği açılırken ve büyük bir istek işlere bölünürken kullan. İşleri Imece Factory'nin doğru sırayla yapabileceği biçimde, bağımlılıklarıyla açar.
---

# Imece Factory için iş açma kuralları

Bu projede işleri Imece Factory yapar: `__LABEL__` etiketli GitHub Issue'larını alır, ajanlara yaptırır ve merge eder.
İşi yapan ajan bu sohbeti görmez; yalnız Issue metnini ve depoyu görür. Kullanıcı iş açmanı istediğinde kodu yazma, işi aç.

## Adımlar

1. Açık işlere bak, aynısı varsa yenisini açma: `gh issue list -R __REPO__ --state open --limit 200`
2. İsteği işlere böl ve her iş çifti için "biri bitmeden öteki başlayabilir mi?" diye sor.
3. Belirsiz ürün kararlarını iş açmadan önce kullanıcıya sor.
4. Listeyi kullanıcıya göster: başlık, öncelik, neye bağlı ve neden. Onay almadan açma; açılan iş kendiliğinden başlayabilir.
5. Önce kimseye bağlı olmayan işleri aç, numaralarını al; sonra onlara bağlı olanları aç.

## İşi bölme

- Bir iş, tek PR'da bitecek ve tek başına test edilebilecek kadar olsun.
- Her iş merge edildiğinde proje çalışır durumda kalsın.
- Birlikte değişmesi gereken küçük parçaları ayırma.

## Bağımlılık

Issue metnine ayrı bir satır olarak, tam bu biçimde yaz:

```
Bağımlı: #51, #52
```

Factory bu satırdaki işler bitmeden işi başlatmaz. "Önce #51 yapılmalı" gibi başka bir yazım işe yaramaz.
Satırı Issue'yu açarken yaz; sonradan eklersen iş o arada başlamış olabilir.

Bağla:
- Bu iş, öteki işin ekleyeceği tabloyu, API'yi, bileşeni ya da ayarı kullanıyorsa.
- İki iş aynı dosyaların aynı bölümünü değiştirecekse (sonraki, öncekine bağlanır).
- Önce kullanıcının yapması gereken bir şey varsa (hesap açma, anahtar alma): onun için ayrı bir `needs-human` işi aç ve ona bağla.

Bağlama:
- İşler yalnızca aynı konudaysa. Gereksiz bağ, paralel yürüyebilecek işleri sıraya sokar.
- Zincirde yalnız doğrudan öncekini yaz: C işi B'ye, B işi A'ya bağlıysa C'ye A'yı yazma.
- Birbirini bekleyen iki iş oluşturma; ikisi de hiç başlamaz.

## Etiketler

| Etiket | Ne zaman |
|---|---|
| `__LABEL__` | Ajanın yapacağı her iş |
| `needs-human` | Yalnız insanın yapabileceği iş; `__LABEL__` yerine bu konur |
| `P0` / `P1` / `P2` / `P3` | Acil / yüksek / normal / düşük; bir tane seç |
| `feat` / `bug` / `sec` / `chore` | Özellik / hata / güvenlik / bakım; bir tane seç |

## Issue metni

```
Bağımlı: #51

## Amaç
Kim için, hangi sorunu çözüyor?

## Yapılacaklar
- ...

## Kapsam dışı
- ...

## Kabul koşulları
1. Gözlenebilir ve test edilebilir bir sonuç.
```

- Bağımlılık yoksa ilk satırı koyma.
- Sohbette konuşulan kararları metne yaz; "konuştuğumuz gibi" deme.
- Hata işinde yeniden üretme adımlarını, beklenen ve görülen sonucu yaz.
- Biliyorsan ilgili dosyaları ve ekranları belirt; çözümü dayatma.
- Parola, anahtar ve kişisel veri yazma.

## Komut

Metni bir dosyaya yazıp aç:

```bash
gh issue create -R __REPO__ --title "Kısa ve net başlık" --body-file is.md --label __LABEL__ --label P2 --label feat
```

"label not found" hatası çıkarsa kullanıcıdan factory ekranında **Ayarlar → GitHub etiketlerini kur** demesini iste.
İşler açılınca kullanıcıya numaraları, bağları ve hangilerinin aynı anda yürüyebileceğini kısaca yaz.
