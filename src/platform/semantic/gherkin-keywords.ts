/**
 * Gherkin 官方支援的關鍵字語言（P1-06；11 §2「第 1 階段的最小匯出」、D66、D250：關鍵字語言是參數，預設英文，只接受 Gherkin
 * 官方支援的語言代碼）。
 *
 * 資料來自 `@cucumber/gherkin` 43.0.0 的 `gherkin-languages.json`，授權條款原文在這段說明的最後。`@cucumber/gherkin` 只是
 * devDependency（RFC 指定只用在測試），所以這裡
 * 收一份匯出要用的關鍵字；tests/semantic-gherkin.test.ts 照下面的規則從套件的 `dialects` 重新算一次，和這份表比對，升級套件
 * 之後語言或關鍵字有變就會失敗，照測試印出的差異更新這份表。
 *
 * 每種語言選一個關鍵字：
 * - `feature`：列表的第一個；`scenario`：列表的最後一個（英文的列表是 `Example`、`Scenario`，選到 `Scenario`，和 spec-tool
 *   的寫法相同）。
 * - 步驟（`given`、`when`、`then`、`and`）：跳過 `* `，只考慮屬於單一種類的關鍵字，再優先選不是其他步驟關鍵字前綴的那一個，
 *   沒有時選第一個。parser 用最長的關鍵字比對（`GherkinClassicTokenMatcher`），選到其他關鍵字的前綴時，以那個關鍵字剩下的
 *   部分開頭的步驟文字會被讀成另一個關鍵字。`longer` 列出這種比選到的關鍵字更長、以它開頭的步驟關鍵字（任何種類），匯出時
 *   步驟寫出來會被它們吃掉就拒絕（`gherkin.ts`）。目前只有 `ht` 的 `when` 沒有別的選擇（`Lè ` 是 `then` 的 `Lè sa a ` 的前綴）。
 * - 關鍵字原樣保留結尾的空白：中文、日文等語言的步驟關鍵字後面不接空白（例如 `假如`）。
 *
 * `@cucumber/gherkin` 的授權條款：
 *
 * MIT License
 *
 * Copyright (c) 2017 Cucumber Ltd, Gaspar Nagy, Björn Rasmusson, Peter Sergeant, and contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
export type GherkinStepType = 'given' | 'when' | 'then' | 'and'

export type GherkinKeywords = Readonly<{
	feature: string
	scenario: string
	given: string
	when: string
	then: string
	and: string
	/** 比這個種類選到的關鍵字更長、以它開頭的其他步驟關鍵字；沒有就省略。 */
	longer?: Readonly<Partial<Record<GherkinStepType, readonly string[]>>>
}>

export const DEFAULT_GHERKIN_LANGUAGE = 'en'

export const GHERKIN_KEYWORDS: Readonly<Record<string, GherkinKeywords>> = Object.freeze({
	"af": { feature: "Funksie", scenario: "Situasie", given: "Gegewe ", when: "Wanneer ", then: "Dan ", and: "En " },
	"am": { feature: "Ֆունկցիոնալություն", scenario: "Սցենար", given: "Դիցուք ", when: "Եթե ", then: "Ապա ", and: "Եվ " },
	"amh": { feature: "ስራ", scenario: "ሁናቴ", given: "የተሰጠ ", when: "መቼ ", then: "ከዚያ ", and: "እና " },
	"an": { feature: "Caracteristica", scenario: "Caso", given: "Dau ", when: "Cuan ", then: "Alavez ", and: "Y " },
	"ar": { feature: "خاصية", scenario: "سيناريو", given: "بفرض ", when: "متى ", then: "اذاً ", and: "و " },
	"ast": { feature: "Carauterística", scenario: "Casu", given: "Dáu ", when: "Cuando ", then: "Entós ", and: "Y " },
	"az": { feature: "Özəllik", scenario: "Ssenari", given: "Tutaq ki ", when: "Əgər ", then: "O halda ", and: "Və " },
	"be": { feature: "Функцыянальнасць", scenario: "Cцэнар", given: "Няхай ", when: "Калі ", then: "Тады ", and: "I " },
	"bg": { feature: "Функционалност", scenario: "Сценарий", given: "Дадено ", when: "Когато ", then: "То ", and: "И " },
	"bm": { feature: "Fungsi", scenario: "Keadaan", given: "Diberi ", when: "Apabila ", then: "Maka ", and: "Dan " },
	"bs": { feature: "Karakteristika", scenario: "Scenario", given: "Dato ", when: "Kada ", then: "Zatim ", and: "I " },
	"ca": { feature: "Característica", scenario: "Escenari", given: "Donat ", when: "Quan ", then: "Aleshores ", and: "I " },
	"cs": { feature: "Požadavek", scenario: "Scénář", given: "Pokud ", when: "Když ", then: "Pak ", and: "A také " },
	"cy-GB": { feature: "Arwedd", scenario: "Scenario", given: "Anrhegedig a ", when: "Pryd ", then: "Yna ", and: "A " },
	"da": { feature: "Egenskab", scenario: "Scenarie", given: "Givet ", when: "Når ", then: "Så ", and: "Og " },
	"de": { feature: "Funktionalität", scenario: "Szenario", given: "Angenommen ", when: "Wenn ", then: "Dann ", and: "Und " },
	"el": { feature: "Δυνατότητα", scenario: "Σενάριο", given: "Δεδομένου ", when: "Όταν ", then: "Τότε ", and: "Και " },
	"em": { feature: "📚", scenario: "📕", given: "😐", when: "🎬", then: "🙏", and: "😂" },
	"en": { feature: "Feature", scenario: "Scenario", given: "Given ", when: "When ", then: "Then ", and: "And " },
	"en-Scouse": { feature: "Feature", scenario: "The thing of it is", given: "Givun ", when: "Wun ", then: "Dun ", and: "An " },
	"en-au": { feature: "Pretty much", scenario: "Awww, look mate", given: "Y'know ", when: "It's just unbelievable ", then: "But at the end of the day I reckon ", and: "Too right " },
	"en-lol": { feature: "OH HAI", scenario: "MISHUN", given: "I CAN HAZ ", when: "WEN ", then: "DEN ", and: "AN " },
	"en-old": { feature: "Hwaet", scenario: "Swa", given: "Thurh ", when: "Bæþsealf ", then: "Tha the ", and: "Ond " },
	"en-pirate": { feature: "Ahoy matey!", scenario: "Heave to", given: "Gangway! ", when: "Blimey! ", then: "Let go and haul ", and: "Aye " },
	"en-tx": { feature: "This ain’t my first rodeo", scenario: "All hat and no cattle", given: "Fixin' to ", when: "Quick out of the chute ", then: "There’s no tree but bears some fruit ", and: "Come hell or high water " },
	"eo": { feature: "Trajto", scenario: "Kazo", given: "Donitaĵo ", when: "Se ", then: "Do ", and: "Kaj " },
	"es": { feature: "Característica", scenario: "Escenario", given: "Dado ", when: "Cuando ", then: "Entonces ", and: "Y " },
	"et": { feature: "Omadus", scenario: "Stsenaarium", given: "Eeldades ", when: "Kui ", then: "Siis ", and: "Ja " },
	"fa": { feature: "ویژگی", scenario: "سناریو", given: "با فرض ", when: "هنگامی ", then: "آنگاه ", and: "و " },
	"fi": { feature: "Ominaisuus", scenario: "Tapaus", given: "Oletetaan ", when: "Kun ", then: "Niin ", and: "Ja " },
	"fr": { feature: "Fonctionnalité", scenario: "Scénario", given: "Soit ", when: "Quand ", then: "Alors ", and: "Et que " },
	"ga": { feature: "Gné", scenario: "Cás", given: "Cuir i gcás go ", when: "Nuair a ", then: "Ansin ", and: "Agus " },
	"gj": { feature: "લક્ષણ", scenario: "સ્થિતિ", given: "આપેલ છે ", when: "ક્યારે ", then: "પછી ", and: "અને " },
	"gl": { feature: "Característica", scenario: "Escenario", given: "Dado ", when: "Cando ", then: "Entón ", and: "E " },
	"he": { feature: "תכונה", scenario: "תרחיש", given: "בהינתן ", when: "כאשר ", then: "אז ", and: "וגם " },
	"hi": { feature: "रूप लेख", scenario: "परिदृश्य", given: "अगर ", when: "जब ", then: "तब ", and: "और " },
	"hr": { feature: "Osobina", scenario: "Scenarij", given: "Zadan ", when: "Kada ", then: "Onda ", and: "I " },
	"ht": { feature: "Karakteristik", scenario: "Senaryo", given: "Sipoze ke ", when: "Lè ", then: "Lè sa a ", and: "Ak ", longer: { when: ["Lè sa a "] } },
	"hu": { feature: "Jellemző", scenario: "Forgatókönyv", given: "Amennyiben ", when: "Majd ", then: "Akkor ", and: "És " },
	"id": { feature: "Fitur", scenario: "Skenario", given: "Dengan ", when: "Ketika ", then: "Maka ", and: "Dan " },
	"is": { feature: "Eiginleiki", scenario: "Atburðarás", given: "Ef ", when: "Þegar ", then: "Þá ", and: "Og " },
	"it": { feature: "Funzionalità", scenario: "Scenario", given: "Dato ", when: "Quando ", then: "Allora ", and: "E " },
	"ja": { feature: "フィーチャ", scenario: "シナリオ", given: "前提", when: "もし", then: "ならば", and: "且つ" },
	"jv": { feature: "Fitur", scenario: "Skenario", given: "Nalika ", when: "Manawa ", then: "Njuk ", and: "Lan " },
	"ka": { feature: "თვისება", scenario: "სცენარი", given: "მოცემული ", when: "როდესაც ", then: "მაშინ ", and: "და " },
	"kn": { feature: "ಹೆಚ್ಚಳ", scenario: "ಕಥಾಸಾರಾಂಶ", given: "ನೀಡಿದ ", when: "ಸ್ಥಿತಿಯನ್ನು ", then: "ನಂತರ ", and: "ಮತ್ತು " },
	"ko": { feature: "기능", scenario: "시나리오", given: "조건 ", when: "만일 ", then: "그러면 ", and: "그리고 " },
	"lt": { feature: "Savybė", scenario: "Scenarijus", given: "Duota ", when: "Kai ", then: "Tada ", and: "Ir " },
	"lu": { feature: "Funktionalitéit", scenario: "Szenario", given: "ugeholl ", when: "wann ", then: "dann ", and: "an " },
	"lv": { feature: "Funkcionalitāte", scenario: "Scenārijs", given: "Kad ", when: "Ja ", then: "Tad ", and: "Un " },
	"mk-Cyrl": { feature: "Функционалност", scenario: "На пример", given: "Дадено ", when: "Кога ", then: "Тогаш ", and: "И " },
	"mk-Latn": { feature: "Funkcionalnost", scenario: "Na primer", given: "Dadeno ", when: "Koga ", then: "Togash ", and: "I " },
	"ml": { feature: "സവിശേഷത", scenario: "രംഗം", given: "നൽകിയത്", when: "എപ്പോൾ", then: "പിന്നെ", and: "ഒപ്പം" },
	"mn": { feature: "Функц", scenario: "Сценар", given: "Өгөгдсөн нь ", when: "Хэрэв ", then: "Тэгэхэд ", and: "Мөн " },
	"mr": { feature: "वैशिष्ट्य", scenario: "परिदृश्य", given: "जर", when: "जेव्हा ", then: "मग ", and: "आणि " },
	"ne": { feature: "सुविधा", scenario: "परिदृश्य", given: "दिइएको ", when: "जब ", then: "त्यसपछि ", and: "र " },
	"nl": { feature: "Functionaliteit", scenario: "Scenario", given: "Gegeven ", when: "Als ", then: "Dan ", and: "En " },
	"no": { feature: "Egenskap", scenario: "Scenario", given: "Gitt ", when: "Når ", then: "Så ", and: "Og " },
	"pa": { feature: "ਖਾਸੀਅਤ", scenario: "ਪਟਕਥਾ", given: "ਜੇਕਰ ", when: "ਜਦੋਂ ", then: "ਤਦ ", and: "ਅਤੇ " },
	"pl": { feature: "Właściwość", scenario: "Scenariusz", given: "Zakładając ", when: "Jeżeli ", then: "Wtedy ", and: "Oraz " },
	"pt": { feature: "Funcionalidade", scenario: "Cenario", given: "Dado ", when: "Quando ", then: "Então ", and: "E " },
	"ro": { feature: "Functionalitate", scenario: "Scenariu", given: "Date fiind ", when: "Cand ", then: "Atunci ", and: "Si " },
	"ru": { feature: "Функция", scenario: "Сценарий", given: "Допустим ", when: "Когда ", then: "То ", and: "И " },
	"sk": { feature: "Požiadavka", scenario: "Scenár", given: "Pokiaľ ", when: "Keď ", then: "Tak ", and: "A tiež " },
	"sl": { feature: "Funkcionalnost", scenario: "Scenarij", given: "Dano ", when: "Ko ", then: "Nato ", and: "In " },
	"sr-Cyrl": { feature: "Функционалност", scenario: "Пример", given: "За дато ", when: "Када ", then: "Онда ", and: "И " },
	"sr-Latn": { feature: "Funkcionalnost", scenario: "Primer", given: "Za dato ", when: "Kada ", then: "Onda ", and: "I " },
	"sv": { feature: "Egenskap", scenario: "Scenario", given: "Givet ", when: "När ", then: "Så ", and: "Och " },
	"ta": { feature: "அம்சம்", scenario: "காட்சி", given: "கொடுக்கப்பட்ட ", when: "எப்போது ", then: "அப்பொழுது ", and: "மேலும் " },
	"te": { feature: "గుణము", scenario: "సన్నివేశం", given: "చెప్పబడినది ", when: "ఈ పరిస్థితిలో ", then: "అప్పుడు ", and: "మరియు " },
	"th": { feature: "โครงหลัก", scenario: "เหตุการณ์", given: "กำหนดให้ ", when: "เมื่อ ", then: "ดังนั้น ", and: "และ " },
	"tlh": { feature: "Qap", scenario: "lut", given: "ghu' noblu' ", when: "qaSDI' ", then: "vaj ", and: "'ej " },
	"tr": { feature: "Özellik", scenario: "Vaka", given: "Mevcut ", when: "Eğer ki ", then: "Beklenen ", and: "Ve " },
	"tt": { feature: "Мөмкинлек", scenario: "Сценарий", given: "Әйтик ", when: "Әгәр ", then: "Нәтиҗәдә ", and: "Һәм " },
	"uk": { feature: "Функціонал", scenario: "Сценарій", given: "Припустимо ", when: "Якщо ", then: "То ", and: "І " },
	"ur": { feature: "صلاحیت", scenario: "منظرنامہ", given: "اگر ", when: "جب ", then: "پھر ", and: "اور " },
	"uz": { feature: "Функционал", scenario: "Сценарий", given: "Belgilangan ", when: "Агар ", then: "Унда ", and: "Ва " },
	"vi": { feature: "Tính năng", scenario: "Kịch bản", given: "Biết ", when: "Khi ", then: "Thì ", and: "Và " },
	"zh-CN": { feature: "功能", scenario: "剧本", given: "假如", when: "当", then: "那么", and: "而且" },
	"zh-TW": { feature: "功能", scenario: "劇本", given: "假如", when: "當", then: "那麼", and: "而且" },
})

/** 是不是 Gherkin 官方支援的語言代碼（大小寫要完全相同，例如 `zh-TW`）。 */
export function isGherkinLanguage(value: unknown): value is string {
	return typeof value === 'string' && Object.hasOwn(GHERKIN_KEYWORDS, value)
}
