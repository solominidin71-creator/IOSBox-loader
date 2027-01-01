// Storefront mapping adapted from MIT-licensed ipatool (see bundled LICENSE-ipatool).
package main

import (
    "encoding/json"
    "io"
    "net/http"
    "net/url"
    "strconv"
    "strings"
    "time"
    "github.com/majd/ipatool/v2/pkg/appstore"
)

var storeFronts = map[string]string{
	"AE": "143481",
	"AG": "143540",
	"AI": "143538",
	"AL": "143575",
	"AM": "143524",
	"AO": "143564",
	"AR": "143505",
	"AT": "143445",
	"AU": "143460",
	"AZ": "143568",
	"BB": "143541",
	"BD": "143490",
	"BE": "143446",
	"BG": "143526",
	"BH": "143559",
	"BM": "143542",
	"BN": "143560",
	"BO": "143556",
	"BR": "143503",
	"BS": "143539",
	"BW": "143525",
	"BY": "143565",
	"BZ": "143555",
	"CA": "143455",
	"CH": "143459",
	"CI": "143527",
	"CL": "143483",
	"CN": "143465",
	"CO": "143501",
	"CR": "143495",
	"CY": "143557",
	"CZ": "143489",
	"DE": "143443",
	"DK": "143458",
	"DM": "143545",
	"DO": "143508",
	"DZ": "143563",
	"EC": "143509",
	"EE": "143518",
	"EG": "143516",
	"ES": "143454",
	"FI": "143447",
	"FR": "143442",
	"GB": "143444",
	"GD": "143546",
	"GE": "143615",
	"GH": "143573",
	"GR": "143448",
	"GT": "143504",
	"GY": "143553",
	"HK": "143463",
	"HN": "143510",
	"HR": "143494",
	"HU": "143482",
	"ID": "143476",
	"IE": "143449",
	"IL": "143491",
	"IN": "143467",
	"IS": "143558",
	"IT": "143450",
	"IQ": "143617",
	"JM": "143511",
	"JO": "143528",
	"JP": "143462",
	"KE": "143529",
	"KN": "143548",
	"KR": "143466",
	"KW": "143493",
	"KY": "143544",
	"KZ": "143517",
	"LB": "143497",
	"LC": "143549",
	"LI": "143522",
	"LK": "143486",
	"LT": "143520",
	"LU": "143451",
	"LV": "143519",
	"MD": "143523",
	"MG": "143531",
	"MK": "143530",
	"ML": "143532",
	"MN": "143592",
	"MO": "143515",
	"MS": "143547",
	"MT": "143521",
	"MU": "143533",
	"MV": "143488",
	"MX": "143468",
	"MY": "143473",
	"NE": "143534",
	"NG": "143561",
	"NI": "143512",
	"NL": "143452",
	"NO": "143457",
	"NP": "143484",
	"NZ": "143461",
	"OM": "143562",
	"PA": "143485",
	"PE": "143507",
	"PH": "143474",
	"PK": "143477",
	"PL": "143478",
	"PT": "143453",
	"PY": "143513",
	"QA": "143498",
	"RO": "143487",
	"RS": "143500",
	"RU": "143469",
	"SA": "143479",
	"SE": "143456",
	"SG": "143464",
	"SI": "143499",
	"SK": "143496",
	"SN": "143535",
	"SR": "143554",
	"SV": "143506",
	"TC": "143552",
	"TH": "143475",
	"TN": "143536",
	"TR": "143480",
	"TT": "143551",
	"TW": "143470",
	"TZ": "143572",
	"UA": "143492",
	"UG": "143537",
	"US": "143441",
	"UY": "143514",
	"UZ": "143566",
	"VC": "143550",
	"VE": "143502",
	"VG": "143543",
	"VN": "143471",
	"YE": "143571",
	"ZA": "143472",
}

func storeCountry(front string) string {
    id := strings.FieldsFunc(front,func(r rune) bool { return r == '-' || r == ',' })
    if len(id) == 0 { return "" }
    for country,value := range storeFronts { if value == id[0] { return strings.ToLower(country) } }
    return ""
}

type catalogItem struct {
    ID int64 `json:"trackId"`
    Artwork string `json:"artworkUrl100"`
    Artist string `json:"artistName"`
    Genre string `json:"primaryGenreName"`
}

func safeArtwork(raw string) string {
    u, err := url.Parse(raw)
    if err != nil || u.Scheme != "https" || u.User != nil || !strings.HasSuffix(strings.ToLower(u.Hostname()), ".mzstatic.com") || u.Port() != "" { return "" }
    return raw
}

// Only public product IDs are sent to Apple's catalog, never session credentials.
func fetchCatalog(apps []appstore.App,country string) map[int64]catalogItem {
    result := make(map[int64]catalogItem)
    if len(apps) == 0 || len(country) != 2 { return result }
    ids := make([]string,0,len(apps))
    allowed := make(map[int64]bool)
    for _, app := range apps { if app.ID > 0 { ids=append(ids,strconv.FormatInt(app.ID,10)); allowed[app.ID]=true } }
    if len(ids)==0 { return result }
    query := url.Values{"id":{strings.Join(ids,",")},"country":{country},"entity":{"software"}}
    client := &http.Client{Timeout:12*time.Second, CheckRedirect:func(*http.Request,[]*http.Request) error { return http.ErrUseLastResponse }}
    resp,err := client.Get("https://itunes.apple.com/lookup?"+query.Encode())
    if err != nil { return result }
    defer resp.Body.Close()
    if resp.StatusCode != http.StatusOK { return result }
    var reply struct { Results []catalogItem `json:"results"` }
    if json.NewDecoder(io.LimitReader(resp.Body,4*1024*1024)).Decode(&reply) != nil { return result }
    for _, item := range reply.Results {
        if allowed[item.ID] { item.Artwork=safeArtwork(item.Artwork); result[item.ID]=item }
    }
    return result
}
