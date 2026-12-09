"""RFC 8292 VAPID ES256 signing, RFC 8291 aes128gcm Web Push encryption, and local TLS cert helpers using OpenSSL 3."""
from base64 import b64decode, b64encode, urlsafe_b64decode, urlsafe_b64encode
import ctypes
import ctypes.util
from datetime import datetime, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import struct
import time
from typing import Any
from urllib.parse import urlsplit


def _load_libcrypto():
    try:
        import _ssl
        dll_dir = Path(_ssl.__file__).parent
        for cand in sorted(dll_dir.glob("*crypto*.dll")):
            return ctypes.CDLL(str(cand))
    except Exception:
        pass
    for name in ("libcrypto.so.3", "libcrypto.3.dylib", ctypes.util.find_library("crypto")):
        if name:
            try:
                return ctypes.CDLL(name)
            except OSError:
                continue
    raise RuntimeError("OpenSSL libcrypto shared library not found.")


_LIB = _load_libcrypto()

_LIB.EVP_PKEY_Q_keygen.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
_LIB.EVP_PKEY_Q_keygen.restype = ctypes.c_void_p
_LIB.EVP_PKEY_free.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKEY_get1_encoded_public_key.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
_LIB.EVP_PKEY_get1_encoded_public_key.restype = ctypes.c_size_t
_LIB.EVP_PKEY_set1_encoded_public_key.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
_LIB.EVP_PKEY_set1_encoded_public_key.restype = ctypes.c_int
_LIB.CRYPTO_free.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
_LIB.EVP_PKEY2PKCS8.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKEY2PKCS8.restype = ctypes.c_void_p
_LIB.PKCS8_PRIV_KEY_INFO_free.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKCS82PKEY.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKCS82PKEY.restype = ctypes.c_void_p
_LIB.d2i_PKCS8_PRIV_KEY_INFO.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_char_p), ctypes.c_long]
_LIB.d2i_PKCS8_PRIV_KEY_INFO.restype = ctypes.c_void_p
_LIB.i2d_PKCS8_PRIV_KEY_INFO.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
_LIB.i2d_PKCS8_PRIV_KEY_INFO.restype = ctypes.c_int
_LIB.EVP_PKEY_CTX_new.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
_LIB.EVP_PKEY_CTX_new.restype = ctypes.c_void_p
_LIB.EVP_PKEY_CTX_free.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKEY_derive_init.argtypes = [ctypes.c_void_p]
_LIB.EVP_PKEY_derive_init.restype = ctypes.c_int
_LIB.EVP_PKEY_derive_set_peer.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
_LIB.EVP_PKEY_derive_set_peer.restype = ctypes.c_int
_LIB.EVP_PKEY_derive.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)]
_LIB.EVP_PKEY_derive.restype = ctypes.c_int
_LIB.EVP_MD_CTX_new.restype = ctypes.c_void_p
_LIB.EVP_MD_CTX_free.argtypes = [ctypes.c_void_p]
_LIB.EVP_sha256.restype = ctypes.c_void_p
_LIB.EVP_DigestSignInit.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
_LIB.EVP_DigestSignInit.restype = ctypes.c_int
_LIB.EVP_DigestSignUpdate.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t]
_LIB.EVP_DigestSignUpdate.restype = ctypes.c_int
_LIB.EVP_DigestSignFinal.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t)]
_LIB.EVP_DigestSignFinal.restype = ctypes.c_int
_LIB.EVP_CIPHER_CTX_new.restype = ctypes.c_void_p
_LIB.EVP_CIPHER_CTX_free.argtypes = [ctypes.c_void_p]
_LIB.EVP_aes_128_gcm.restype = ctypes.c_void_p
_LIB.EVP_EncryptInit_ex.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p]
_LIB.EVP_EncryptInit_ex.restype = ctypes.c_int
_LIB.EVP_EncryptUpdate.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.c_char_p, ctypes.c_int]
_LIB.EVP_EncryptUpdate.restype = ctypes.c_int
_LIB.EVP_EncryptFinal_ex.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
_LIB.EVP_EncryptFinal_ex.restype = ctypes.c_int
_LIB.EVP_CIPHER_CTX_ctrl.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
_LIB.EVP_CIPHER_CTX_ctrl.restype = ctypes.c_int

# X.509 self-signed local SAN cert support
_LIB.X509_new.restype = ctypes.c_void_p
_LIB.X509_free.argtypes = [ctypes.c_void_p]
_LIB.X509_set_version.argtypes = [ctypes.c_void_p, ctypes.c_long]
_LIB.X509_set_version.restype = ctypes.c_int
_LIB.X509_get_serialNumber.argtypes = [ctypes.c_void_p]
_LIB.X509_get_serialNumber.restype = ctypes.c_void_p
_LIB.ASN1_INTEGER_set.argtypes = [ctypes.c_void_p, ctypes.c_long]
_LIB.ASN1_INTEGER_set.restype = ctypes.c_int
_LIB.X509_getm_notBefore.argtypes = [ctypes.c_void_p]
_LIB.X509_getm_notBefore.restype = ctypes.c_void_p
_LIB.X509_getm_notAfter.argtypes = [ctypes.c_void_p]
_LIB.X509_getm_notAfter.restype = ctypes.c_void_p
_LIB.X509_gmtime_adj.argtypes = [ctypes.c_void_p, ctypes.c_long]
_LIB.X509_gmtime_adj.restype = ctypes.c_void_p
_LIB.X509_set_pubkey.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
_LIB.X509_set_pubkey.restype = ctypes.c_int
_LIB.X509_get_subject_name.argtypes = [ctypes.c_void_p]
_LIB.X509_get_subject_name.restype = ctypes.c_void_p
_LIB.X509_NAME_add_entry_by_txt.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_int, ctypes.c_int]
_LIB.X509_NAME_add_entry_by_txt.restype = ctypes.c_int
_LIB.X509_set_issuer_name.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
_LIB.X509_set_issuer_name.restype = ctypes.c_int
_LIB.X509V3_EXT_conf_nid.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_char_p]
_LIB.X509V3_EXT_conf_nid.restype = ctypes.c_void_p
_LIB.X509_add_ext.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int]
_LIB.X509_add_ext.restype = ctypes.c_int
_LIB.X509_EXTENSION_free.argtypes = [ctypes.c_void_p]
_LIB.X509_sign.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
_LIB.X509_sign.restype = ctypes.c_int
_LIB.i2d_X509.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
_LIB.i2d_X509.restype = ctypes.c_int


def b64u_encode(raw: bytes) -> str:
    return urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def b64u_decode(text: str) -> bytes:
    pad = "=" * ((4 - len(text) % 4) % 4)
    return urlsafe_b64decode(text + pad)


def _export_pkcs8_and_pub(pkey: int) -> tuple[bytes, bytes]:
    p8 = _LIB.EVP_PKEY2PKCS8(pkey)
    if not p8:
        raise RuntimeError("Failed converting EC key to PKCS8.")
    try:
        out = ctypes.c_void_p()
        der_len = _LIB.i2d_PKCS8_PRIV_KEY_INFO(p8, ctypes.byref(out))
        if der_len <= 0:
            raise RuntimeError("Failed serializing PKCS8 private key.")
        try:
            priv_der = ctypes.string_at(out, der_len)
        finally:
            _LIB.CRYPTO_free(out, None, 0)
    finally:
        _LIB.PKCS8_PRIV_KEY_INFO_free(p8)

    pub_ptr = ctypes.c_void_p()
    pub_len = _LIB.EVP_PKEY_get1_encoded_public_key(pkey, ctypes.byref(pub_ptr))
    if pub_len != 65:
        if pub_ptr:
            _LIB.CRYPTO_free(pub_ptr, None, 0)
        raise RuntimeError(f"Expected 65-byte uncompressed P-256 point, got {pub_len}.")
    try:
        pub_raw = ctypes.string_at(pub_ptr, pub_len)
    finally:
        _LIB.CRYPTO_free(pub_ptr, None, 0)
    return priv_der, pub_raw


def _load_pkcs8_pkey(priv_der: bytes) -> int:
    ptr = ctypes.c_char_p(priv_der)
    p8 = _LIB.d2i_PKCS8_PRIV_KEY_INFO(None, ctypes.byref(ptr), len(priv_der))
    if not p8:
        raise RuntimeError("Invalid PKCS8 private key.")
    try:
        pkey = _LIB.EVP_PKCS82PKEY(p8)
        if not pkey:
            raise RuntimeError("Failed loading EVP_PKEY from PKCS8.")
        return pkey
    finally:
        _LIB.PKCS8_PRIV_KEY_INFO_free(p8)


def generate_vapid_keypair() -> dict[str, str]:
    """Generate an ECDSA P-256 VAPID keypair without external dependencies."""
    pkey = _LIB.EVP_PKEY_Q_keygen(None, None, b"EC", b"P-256")
    if not pkey:
        raise RuntimeError("OpenSSL P-256 key generation failed.")
    try:
        priv_der, pub_raw = _export_pkcs8_and_pub(pkey)
        return {
            "private_pkcs8_b64": b64u_encode(priv_der),
            "public_key": b64u_encode(pub_raw),
        }
    finally:
        _LIB.EVP_PKEY_free(pkey)


def load_or_create_vapid_keys(storage_dir: Path, *, store: Any | None = None) -> dict[str, str]:
    env_priv = os.getenv("MOBILE_VAPID_PRIVATE_PKCS8_B64", "").strip()
    env_pub = os.getenv("MOBILE_VAPID_PUBLIC_KEY", "").strip()
    if env_priv and env_pub:
        return {"private_pkcs8_b64": env_priv, "public_key": env_pub}
    if store is not None:
        try:
            saved = store.get_kv("vapid_keys")
            if isinstance(saved, dict) and saved.get("private_pkcs8_b64") and saved.get("public_key"):
                return {
                    "private_pkcs8_b64": str(saved["private_pkcs8_b64"]),
                    "public_key": str(saved["public_key"]),
                }
        except Exception:
            pass
    vapid_file = storage_dir / "erp_vapid_keys.json"
    if vapid_file.exists():
        try:
            data = json.loads(vapid_file.read_text(encoding="utf-8"))
            if data.get("private_pkcs8_b64") and data.get("public_key"):
                loaded = {
                    "private_pkcs8_b64": str(data["private_pkcs8_b64"]),
                    "public_key": str(data["public_key"]),
                }
                if store is not None:
                    try:
                        store.set_kv("vapid_keys", loaded)
                    except Exception:
                        pass
                return loaded
        except Exception:
            pass
    keys = generate_vapid_keypair()
    if store is not None:
        try:
            store.set_kv("vapid_keys", keys)
        except Exception:
            pass
    if store is None or getattr(store, "storage_mode", "sqlite_local") == "sqlite_local":
        storage_dir.mkdir(parents=True, exist_ok=True)
        vapid_file.write_text(json.dumps(keys, indent=2), encoding="utf-8")
    return keys


def _der_sig_to_p1363(der: bytes) -> bytes:
    if len(der) < 8 or der[0] != 0x30:
        raise ValueError("Invalid ECDSA DER signature.")
    pos = 2 if der[1] < 0x80 else 2 + (der[1] & 0x7F)
    if der[pos] != 0x02:
        raise ValueError("Invalid DER r integer.")
    r_len = der[pos + 1]
    r_bytes = der[pos + 2 : pos + 2 + r_len]
    pos = pos + 2 + r_len
    if der[pos] != 0x02:
        raise ValueError("Invalid DER s integer.")
    s_len = der[pos + 1]
    s_bytes = der[pos + 2 : pos + 2 + s_len]
    r_pad = r_bytes[-32:].rjust(32, b"\x00")
    s_pad = s_bytes[-32:].rjust(32, b"\x00")
    return r_pad + s_pad


def sign_vapid_jwt(
    endpoint: str,
    *,
    private_pkcs8_b64: str,
    public_key_b64: str,
    subject: str = "mailto:notifications@localhost.invalid",
    ttl_seconds: int = 3600,
) -> dict[str, str]:
    """Create RFC 8292 Authorization + Crypto-Key headers for Web Push."""
    parsed = urlsplit(endpoint)
    aud = f"{parsed.scheme}://{parsed.netloc}"
    header = b64u_encode(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode("utf-8"))
    claims = b64u_encode(
        json.dumps(
            {"aud": aud, "exp": int(time.time()) + max(60, min(43200, int(ttl_seconds))), "sub": subject},
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header}.{claims}".encode("ascii")
    pkey = _load_pkcs8_pkey(b64u_decode(private_pkcs8_b64))
    mdctx = _LIB.EVP_MD_CTX_new()
    try:
        if not mdctx:
            raise RuntimeError("EVP_MD_CTX_new failed.")
        if _LIB.EVP_DigestSignInit(mdctx, None, _LIB.EVP_sha256(), None, pkey) != 1:
            raise RuntimeError("EVP_DigestSignInit failed.")
        if _LIB.EVP_DigestSignUpdate(mdctx, signing_input, len(signing_input)) != 1:
            raise RuntimeError("EVP_DigestSignUpdate failed.")
        sig_len = ctypes.c_size_t(128)
        sig_buf = ctypes.create_string_buffer(128)
        if _LIB.EVP_DigestSignFinal(mdctx, sig_buf, ctypes.byref(sig_len)) != 1:
            raise RuntimeError("EVP_DigestSignFinal failed.")
        raw_sig = _der_sig_to_p1363(sig_buf.raw[: sig_len.value])
    finally:
        if mdctx:
            _LIB.EVP_MD_CTX_free(mdctx)
        _LIB.EVP_PKEY_free(pkey)

    jwt = f"{header}.{claims}.{b64u_encode(raw_sig)}"
    return {
        "Authorization": f"vapid t={jwt}, k={public_key_b64}",
        "Crypto-Key": f"p256ecdsa={public_key_b64}",
    }


def _hkdf_sha256(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    okm = b""
    prev = b""
    counter = 1
    while len(okm) < length:
        prev = hmac.new(prk, prev + info + bytes([counter]), hashlib.sha256).digest()
        okm += prev
        counter += 1
    return okm[:length]


def encrypt_web_push_payload(payload: bytes, *, p256dh_b64: str, auth_b64: str) -> bytes:
    """Encrypt Web Push payload per RFC 8291 (aes128gcm content-encoding)."""
    ua_public = b64u_decode(p256dh_b64)
    auth_secret = b64u_decode(auth_b64)
    if len(ua_public) != 65 or ua_public[0] != 0x04:
        raise ValueError("Subscriber p256dh key must be a 65-byte uncompressed P-256 point.")
    if len(auth_secret) < 16:
        raise ValueError("Subscriber auth secret must be at least 16 bytes.")

    as_pkey = _LIB.EVP_PKEY_Q_keygen(None, None, b"EC", b"P-256")
    ua_pkey = _LIB.EVP_PKEY_Q_keygen(None, None, b"EC", b"P-256")
    pctx = None
    cctx = None
    try:
        if not as_pkey or not ua_pkey:
            raise RuntimeError("Failed initializing P-256 keys.")
        if _LIB.EVP_PKEY_set1_encoded_public_key(ua_pkey, ua_public, len(ua_public)) != 1:
            raise ValueError("Invalid subscriber P-256 public key.")
        _, as_public = _export_pkcs8_and_pub(as_pkey)

        pctx = _LIB.EVP_PKEY_CTX_new(as_pkey, None)
        if not pctx or _LIB.EVP_PKEY_derive_init(pctx) != 1 or _LIB.EVP_PKEY_derive_set_peer(pctx, ua_pkey) != 1:
            raise RuntimeError("ECDH initialization failed.")
        sec_len = ctypes.c_size_t(64)
        sec_buf = ctypes.create_string_buffer(64)
        if _LIB.EVP_PKEY_derive(pctx, sec_buf, ctypes.byref(sec_len)) != 1:
            raise RuntimeError("ECDH key derivation failed.")
        ecdh_secret = sec_buf.raw[: sec_len.value]

        key_info = b"WebPush: info\x00" + ua_public + as_public
        ikm = _hkdf_sha256(auth_secret, ecdh_secret, key_info, 32)
        salt = os.urandom(16)
        cek = _hkdf_sha256(salt, ikm, b"Content-Encoding: aes128gcm\x00", 16)
        nonce = _hkdf_sha256(salt, ikm, b"Content-Encoding: nonce\x00", 12)

        padded = payload + b"\x02"
        cctx = _LIB.EVP_CIPHER_CTX_new()
        if not cctx:
            raise RuntimeError("EVP_CIPHER_CTX_new failed.")
        if _LIB.EVP_EncryptInit_ex(cctx, _LIB.EVP_aes_128_gcm(), None, cek, nonce) != 1:
            raise RuntimeError("AES-128-GCM init failed.")
        out_buf = ctypes.create_string_buffer(len(padded) + 32)
        out_len = ctypes.c_int(0)
        if _LIB.EVP_EncryptUpdate(cctx, out_buf, ctypes.byref(out_len), padded, len(padded)) != 1:
            raise RuntimeError("AES-128-GCM update failed.")
        fin_buf = ctypes.create_string_buffer(16)
        fin_len = ctypes.c_int(0)
        if _LIB.EVP_EncryptFinal_ex(cctx, fin_buf, ctypes.byref(fin_len)) != 1:
            raise RuntimeError("AES-128-GCM final failed.")
        tag_buf = ctypes.create_string_buffer(16)
        if _LIB.EVP_CIPHER_CTX_ctrl(cctx, 0x10, 16, tag_buf) != 1:  # EVP_CTRL_GCM_GET_TAG = 0x10
            raise RuntimeError("AES-128-GCM get tag failed.")
        ciphertext = out_buf.raw[: out_len.value] + fin_buf.raw[: fin_len.value] + tag_buf.raw[:16]
        header = salt + struct.pack(">I", 4096) + bytes([len(as_public)]) + as_public
        return header + ciphertext
    finally:
        if cctx:
            _LIB.EVP_CIPHER_CTX_free(cctx)
        if pctx:
            _LIB.EVP_PKEY_CTX_free(pctx)
        if as_pkey:
            _LIB.EVP_PKEY_free(as_pkey)
        if ua_pkey:
            _LIB.EVP_PKEY_free(ua_pkey)


def ensure_local_tls_cert(tls_dir: Path, *, san_ips: tuple[str, ...] = ("127.0.0.1",), san_dns: tuple[str, ...] = ("localhost",)) -> tuple[Path, Path]:
    """Generate a self-signed P-256 SAN TLS certificate + private key PEM for local HTTPS mobile testing."""
    tls_dir.mkdir(parents=True, exist_ok=True)
    cert_path = tls_dir / "mobile-gateway.crt"
    key_path = tls_dir / "mobile-gateway.key"
    if cert_path.exists() and key_path.exists():
        return cert_path, key_path

    pkey = _LIB.EVP_PKEY_Q_keygen(None, None, b"EC", b"P-256")
    x509 = _LIB.X509_new()
    if not pkey or not x509:
        raise RuntimeError("Failed initializing TLS cert structures.")
    try:
        priv_der, _ = _export_pkcs8_and_pub(pkey)
        _LIB.X509_set_version(x509, 2)
        _LIB.ASN1_INTEGER_set(_LIB.X509_get_serialNumber(x509), int.from_bytes(os.urandom(4), "big") & 0x7FFFFFFF)
        _LIB.X509_gmtime_adj(_LIB.X509_getm_notBefore(x509), 0)
        _LIB.X509_gmtime_adj(_LIB.X509_getm_notAfter(x509), 365 * 24 * 3600)
        _LIB.X509_set_pubkey(x509, pkey)
        subj = _LIB.X509_get_subject_name(x509)
        _LIB.X509_NAME_add_entry_by_txt(subj, b"CN", 0x1001, b"Browser Assistant Mobile Gateway", -1, -1, 0)
        _LIB.X509_set_issuer_name(x509, subj)

        san_entries = [f"DNS:{d}" for d in san_dns if d] + [f"IP:{ip}" for ip in san_ips if ip]
        san_val = ",".join(san_entries).encode("ascii")
        ext_san = _LIB.X509V3_EXT_conf_nid(None, None, 85, san_val)  # NID_subject_alt_name = 85
        if ext_san:
            _LIB.X509_add_ext(x509, ext_san, -1)
            _LIB.X509_EXTENSION_free(ext_san)

        if _LIB.X509_sign(x509, pkey, _LIB.EVP_sha256()) <= 0:
            raise RuntimeError("X509_sign failed.")
        cert_ptr = ctypes.c_void_p()
        cert_len = _LIB.i2d_X509(x509, ctypes.byref(cert_ptr))
        if cert_len <= 0:
            raise RuntimeError("i2d_X509 failed.")
        try:
            cert_der = ctypes.string_at(cert_ptr, cert_len)
        finally:
            _LIB.CRYPTO_free(cert_ptr, None, 0)

        cert_pem = "-----BEGIN CERTIFICATE-----\n" + "\n".join(
            [b64encode(cert_der).decode("ascii")[i : i + 64] for i in range(0, len(b64encode(cert_der)), 64)]
        ) + "\n-----END CERTIFICATE-----\n"
        key_pem = "-----BEGIN PRIVATE KEY-----\n" + "\n".join(
            [b64encode(priv_der).decode("ascii")[i : i + 64] for i in range(0, len(b64encode(priv_der)), 64)]
        ) + "\n-----END PRIVATE KEY-----\n"
        cert_path.write_text(cert_pem, encoding="utf-8")
        key_path.write_text(key_pem, encoding="utf-8")
        return cert_path, key_path
    finally:
        _LIB.X509_free(x509)
        _LIB.EVP_PKEY_free(pkey)
