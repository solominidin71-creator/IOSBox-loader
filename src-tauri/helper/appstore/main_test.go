package main

import (
    "encoding/json"
    "testing"
    "github.com/majd/ipatool/v2/pkg/appstore"
)
func TestMemoryKeychainDropsPassword(t *testing.T) {
    m := memoryKeys{items:make(map[string][]byte)}
    data, _ := json.Marshal(appstore.Account{Email:"test@example.invalid",Password:"test-only",PasswordToken:"test-token"})
    if err := m.Set("account",data); err != nil { t.Fatal(err) }
    stored, err := m.Get("account")
    if err != nil { t.Fatal(err) }
    var account appstore.Account
    if err := json.Unmarshal(stored,&account); err != nil { t.Fatal(err) }
    if account.Password != "" || account.PasswordToken != "test-token" { t.Fatal("unexpected session content") }
    m.reset()
    if _, err := m.Get("account"); err == nil { t.Fatal("session not cleared") }
}
func TestStatusWithoutLogin(t *testing.T) {
    var s session
    if response := s.handle(request{Action:"status"}); response.Status != "signed_out" { t.Fatal("unexpected status") }
    if response := s.handle(request{Action:"list",Page:1}); response.Status != "signed_out" { t.Fatal("unexpected list status") }
}
