//! A throwaway CA for the tests (openssl, EC P-256, CN "LineKeeper Up test CA"), and its SPKI
//! fingerprint computed independently with `openssl x509 -pubkey | openssl pkey -pubin -outform DER
//! | openssl dgst -sha256 -binary | openssl base64`. The key was discarded; nothing trusts it.

pub const CA_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBpTCCAUugAwIBAgIUeLA3nkje5Hzp1TwXWuWVLSi7r8YwCgYIKoZIzj0EAwIw
IDEeMBwGA1UEAwwVTGluZUtlZXBlciBVcCB0ZXN0IENBMB4XDTI2MTAwNzAyNTIw
MloXDTM2MTAwNDAyNTIwMlowIDEeMBwGA1UEAwwVTGluZUtlZXBlciBVcCB0ZXN0
IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtLaJ4lAk3+1N1YfgVhUcW/LZ
50qdzvDVUg/nQFQZpJpqck9e2H0uzO/f0Z7BLvPibCnVc0VpplafTycltzs+zaNj
MGEwHQYDVR0OBBYEFEc3umyUwVgKHw15X9BoZip4PYO7MB8GA1UdIwQYMBaAFEc3
umyUwVgKHw15X9BoZip4PYO7MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQD
AgEGMAoGCCqGSM49BAMCA0gAMEUCIQCHVu6/ArTJ8V2xW7/bb1453HBnKExgsKMM
LukpCHJFywIgIyot+IT2LalvpwR/+LW3l72KSkpndYWQL1zd3iNAVkE=
-----END CERTIFICATE-----
";

pub const CA_FINGERPRINT: &str = "sha256:PLC+bbkwYqREd6hHWOkPDcmn+Ba7c1F6UKeGPQtFDpE=";
