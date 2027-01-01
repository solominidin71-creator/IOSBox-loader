package main

import (
    "archive/zip"
    "os"
    "path/filepath"
    "testing"
)

func TestValidVersionID(t *testing.T) {
    for _, value := range []string{"", "0", "-1", "01", "1.2", "18446744073709551616"} {
        if validVersionID(value) { t.Fatalf("accepted invalid version identifier %q",value) }
    }
    if !validVersionID("887019421") { t.Fatal("valid identifier rejected") }
}

func TestInspectIPA(t *testing.T) {
    path := filepath.Join(t.TempDir(),"example.ipa")
    f, err := os.Create(path)
    if err != nil { t.Fatal(err) }
    z := zip.NewWriter(f)
    entry, err := z.Create("Payload/Test.app/Info.plist")
    if err != nil { t.Fatal(err) }
    _, err = entry.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>example.test</string><key>CFBundleShortVersionString</key><string>1.2.3</string><key>MinimumOSVersion</key><string>15.0</string></dict></plist>`))
    if err != nil { t.Fatal(err) }
    if err=z.Close(); err!=nil { t.Fatal(err) }
    if err=f.Close(); err!=nil { t.Fatal(err) }
    bundle,version,minimum,err:=inspectIPA(path)
    if err!=nil || bundle!="example.test" || version!="1.2.3" || minimum!="15.0" {
        t.Fatalf("unexpected metadata: %s %s %s %v",bundle,version,minimum,err)
    }
}
