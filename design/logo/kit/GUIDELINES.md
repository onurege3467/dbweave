# dbweave logo: kullanım kılavuzu

**Fikir:** Veritabanı bir iplik makarası. Üç renkli disk üç farklı veritabanını, uçtan çıkan iplik ise hepsini bağlayan tek API'yi anlatır.

## Dosyalar

| Dosya | Ne zaman |
|---|---|
| `dbweave-horizontal.svg` | Varsayılan: README, web sitesi başlığı |
| `dbweave-horizontal-dark.svg` | Koyu zemin |
| `dbweave-stacked.svg` (+ `-dark`, `-black`) | Kare/dar alanlar, sosyal görseller |
| `dbweave-symbol.svg` | Tek başına sembol (64 px ve üstü) |
| `dbweave-symbol-small.svg` | 16–48 px: sarım çizgileri yok, iplik kalın |
| `dbweave-symbol-dark.svg` | Koyu zeminde sembol (açık renk makara başlıkları) |
| `dbweave-symbol-black.svg` / `-white.svg` | Tek renk baskı, kazıma, damga |
| `dbweave-wordmark*.svg` | Yalnızca yazı |
| `icons/` | favicon.ico/svg, 16/32/48 px, apple-touch, 192/512, maskable, webmanifest, `<head>` parçası |

Kaynak: `build.py` her şeyi yeniden üretir (`python3 build.py`). Renkleri ve oranları orada değiştirin, SVG'leri elle düzenlemeyin.

## Renkler

| Ad | HEX | RGB | Kullanım |
|---|---|---|---|
| Indigo | `#4F46E5` | 79 70 229 | Üst disk, yazıdaki "db" |
| Teal | `#14B8A6` | 20 184 166 | Orta disk |
| Amber | `#F59E0B` | 245 158 11 | Alt disk ve iplik |
| Ink | `#1C2024` | 28 32 36 | Makara başlıkları, "weave" |
| Koyu zeminde "db" | `#8B7CF6` | 139 124 246 | |
| Koyu zeminde ink | `#EDEEF0` | 237 238 240 | |
| Uygulama ikonu zemini | `#EEF0FF` | 238 240 255 | |

Disk sırası (indigo, teal, amber) sabittir; iplik her zaman amber'dir ve alt diskten çıkar.

## Boşluk ve boyut

- **Boşluk:** Logonun çevresinde en az bir makara başlığı yüksekliği (sembol yüksekliğinin ~%10'u) boş bırakın.
- **En küçük boyut:** Yatay logo 120 px genişlik; sembol 24 px (altında `-small` sürümünü kullanın); favicon 16 px.

## Yapmayın

- Renkleri değiştirmeyin, disk sırasını karıştırmayın, gradyan ya da gölge eklemeyin.
- Logoyu esnetmeyin, döndürmeyin, yazıyı başka bir fontla yeniden yazmayın.
- Açık renkli makara başlıklı sürümü açık zeminde, koyu sürümü koyu zeminde kullanmayın.
- Karmaşık fotoğraf zemininde renkli sürüm yerine tek renk (`-white` / `-black`) kullanın.

## Notlar

- Yazı özel çizilmiş monoline harflerdir; font lisansı gerekmez.
- Master dosyalar çizgi (stroke) kullanır. Kesim/kazıma için Inkscape veya Illustrator'da "stroke to path" uygulayın.
- Ticari marka taraması yapılmadı; marka tescili düşünülüyorsa profesyonel bir arama önerilir.
