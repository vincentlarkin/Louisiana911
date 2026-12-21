"""Caddo 911 source adapter."""

from __future__ import annotations

import re
import ssl

import requests
from bs4 import BeautifulSoup
from requests.adapters import HTTPAdapter
from urllib3.util.ssl_ import create_urllib3_context


FEED_ORIGIN = "https://ias.ecc.caddo911.com/"
BASE_URL = f"{FEED_ORIGIN}All_ActiveEvents.aspx"

# OpenSSL's X509_V_FLAG_NO_CHECK_TIME, which the ssl module does not name.
_NO_CHECK_TIME = 0x200000

# The county's certificate (renewed Dec 2026) chains to GoDaddy's new
# "GoDaddy TLS Root CA - R1", which certifi does not carry yet, and the server
# sends only the leaf and the "GoDaddy TLS Intermediate CA DV - R1v1"
# intermediate. This is GoDaddy's published cross-certificate for R1, signed by
# "Go Daddy Root Certificate Authority - G2" (in certifi), so the chain still
# ends at a root certifi already trusts. Source:
# https://certs.godaddy.com/repository/gd_tls_root-r1-cross-g2.crt.pem
# SHA-256 7B:CB:0F:2F:2D:10:31:A6:AF:8D:61:BA:A8:35:D2:83:5A:3B:8B:CC:26:D9:4A:3B:04:8B:16:55:FB:81:29:8C
GODADDY_R1_CROSS_G2 = """\
-----BEGIN CERTIFICATE-----
MIIFhjCCBG6gAwIBAgIRAJDebH+ztQs8BhdyT8E0Aq0wDQYJKoZIhvcNAQELBQAw
gYMxCzAJBgNVBAYTAlVTMRAwDgYDVQQIEwdBcml6b25hMRMwEQYDVQQHEwpTY290
dHNkYWxlMRowGAYDVQQKExFHb0RhZGR5LmNvbSwgSW5jLjExMC8GA1UEAxMoR28g
RGFkZHkgUm9vdCBDZXJ0aWZpY2F0ZSBBdXRob3JpdHkgLSBHMjAeFw0yNTA5MjQx
MjAwMDBaFw0zNzEyMzEyMzU5NTlaMEYxCzAJBgNVBAYTAlVTMRQwEgYDVQQKEwtH
b0RhZGR5LmNvbTEhMB8GA1UEAxMYR29EYWRkeSBUTFMgUm9vdCBDQSAtIFIxMIIC
IjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAwutyndeeSeRO9j0jUjOxADwr
++nlMlGJiwJlYyK1fEYf7IPX50+4LmdXO7oEuVdZnx/sTtyzuUYFR7KB5vYKysRL
HW4W0HxHclHhQ4Aw0T8quVgXAcHJ0XUmFy20wQSSiMGq30h/4qzwajYF7isgCPj3
nIXMCsA9zwDHaTIaCp/1KXRLVJRvGS681Giaxve42D6txJaDjNRWLFCKMhmbYAgH
E1b2DNqCGzp2eiDquCrAFgqTtY2Fk58BOSr8YdT2CWeaKIwx4U8raSqj1g1aTXs3
MRiasGnoQsnAzCG66lcuJ+ag4AvZrG+Q7VyLrpYoHE8Hk4+DLlZ92FinuXYDPx30
wMpYJjA9OlGPB/jUCAYqGvAyMQn4f+0b7C7u9YfQGT4F+XaAG03IaO85sYkcyAm6
w8BINtZOEFrDg+sDqwpM09pAJi1UJiLqH8lcHf0/aKVOLF4L2GIQWY+TCmWCN/+3
/sK8XpegJEgWRTa9Rg3lZD26kthFMxkhWsc7Ec5zF6+9sPaNK4jPZnJ1ZZ3BLOhB
vyDn9uaF+tfAs+UIBmGHH4TmWMz84uWRrJKiLfmYYTgxU5+V33gnubXVR5jvq3jd
EgZbQcXt/CbnnoLe2F3vRFncpbBKI4ElAbMMzONj5HneQmdSWM9KVKoN6ZQTV+wb
t684+CtlJdzys/ZZMDECAwEAAaOCAS8wggErMA4GA1UdDwEB/wQEAwIBhjATBgNV
HSUEDDAKBggrBgEFBQcDATAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBTsUhGV
cHMZyN7KSEOXSxw1JCJDUDAfBgNVHSMEGDAWgBQ6moUHEGcotu/2vQVBbiDBlNoP
3jBUBggrBgEFBQcBAQRIMEYwRAYIKwYBBQUHMAKGOGh0dHA6Ly9jZXJ0aWZpY2F0
ZXMuZ29kYWRkeS5jb20vcmVwb3NpdG9yeS9nZHJvb3QtZzIuY3J0MCYGA1UdIAQf
MB0wCAYGZ4EMAQIBMAgGBmeBDAECAjAHBgVngQwBATA1BgNVHR8ELjAsMCqgKKAm
hiRodHRwOi8vY3JsLmdvZGFkZHkuY29tL2dkcm9vdC1nMi5jcmwwDQYJKoZIhvcN
AQELBQADggEBAEhbCwX1uaC5L9mJ+D6X4P/VH6Q2+zfX+dXnEBNNoE/xqboBmdFg
4SPi0+cRl1DBGELmn7L3wXdzuTh+e4bHIgvbzoZL8UJjQbTfE5w/EUU9tn0vsPxh
MgN2uWpme0gEGNTwUoX9D36vh1cDardevHaSbNYXRPR40Hrv5dHgoP0FVeaCZ09u
q2mtRVg6PSIQE5ycT2gPrbFxfo+lF/zxCy6BXkf46toy8AVz30rAYkVBNSqGANO0
rAeYLisohAJC59e+sjjxyFL9i8iYuD1PjUUYTNtQPPeOQKAhAmEphJ0iWPt98lrI
NaewsVVCcxYIgvifrn/Ptta4PPW7Z35c+Yc=
-----END CERTIFICATE-----
"""


class _FeedAdapter(HTTPAdapter):
    """
    Verify the feed against certifi plus GoDaddy's R1 cross-certificate.

    With ignore_dates, skip only the validity dates; the issuer and hostname
    are still verified.
    """

    def __init__(self, *, ignore_dates: bool = False, **kwargs):
        self.ignore_dates = ignore_dates  # init_poolmanager runs inside __init__
        super().__init__(**kwargs)

    def init_poolmanager(self, *args, **kwargs):
        context = create_urllib3_context()
        context.verify_mode = ssl.CERT_REQUIRED
        context.check_hostname = True
        context.load_verify_locations(cadata=GODADDY_R1_CROSS_G2)
        if self.ignore_dates:
            context.verify_flags |= _NO_CHECK_TIME
        super().init_poolmanager(*args, ssl_context=context, **kwargs)


def _open_feed(session: requests.Session, timeout_seconds: int) -> requests.Response:
    """Load the feed, tolerating an expired certificate on the feed's own host."""
    session.mount(FEED_ORIGIN, _FeedAdapter())
    try:
        return session.get(BASE_URL, timeout=timeout_seconds, allow_redirects=True)
    except requests.exceptions.SSLError as error:
        if "certificate has expired" not in str(error):
            raise
    print("[CADDO] Feed certificate has expired; reading it without the date check", flush=True)
    session.mount(FEED_ORIGIN, _FeedAdapter(ignore_dates=True))
    return session.get(BASE_URL, timeout=timeout_seconds, allow_redirects=True)


def scrape(*, user_agent: str, timeout_seconds: int = 15) -> tuple[list[dict], str | None]:
    """
    Scrape active incidents from Caddo 911.

    Returns:
      (incidents, refreshed_at_text)
    """
    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.5",
            "Connection": "keep-alive",
        }
    )

    # First request establishes ASP.NET cookies.
    response = _open_feed(session, timeout_seconds)
    if "AspxAutoDetectCookieSupport" in response.url or response.status_code == 302:
        response = session.get(f"{BASE_URL}?AspxAutoDetectCookieSupport=1", timeout=timeout_seconds)
    response.raise_for_status()

    soup = BeautifulSoup(response.text, "html.parser")
    incidents: list[dict] = []
    refreshed_at_text: str | None = None

    strings = list(soup.stripped_strings)
    for index, text in enumerate(strings):
        if "Refreshed at:" in text:
            value = text.split("Refreshed at:", 1)[1].strip()
            # The live page puts the label in <b> and its value in a sibling.
            if not value and index + 1 < len(strings):
                value = strings[index + 1]
            if re.fullmatch(r"[A-Za-z]+\s+\d{1,2}\s+\d{1,2}:\d{2}", value):
                refreshed_at_text = value
            break

    table = soup.find("table", id="ctl00_MainContent_GV_AE_ALL_P")
    expected_headers = ["Agency", "Time", "Units", "Description", "Street", "Cross Streets", "Mun"]
    if (table is None or not refreshed_at_text
            or [cell.get_text(strip=True) for cell in table.find_all("th")] != expected_headers):
        raise ValueError("Caddo active-event table or refresh marker is missing or unrecognized")

    for row in table.find_all("tr"):
        cells = row.find_all("td")
        if not cells:
            continue
        if len(cells) != 7:
            raise ValueError("Caddo active-event row has an unexpected layout")

        agency = cells[0].get_text(strip=True)
        time_val = cells[1].get_text(strip=True)
        units = cells[2].get_text(strip=True)
        description = cells[3].get_text(strip=True)
        street = cells[4].get_text(strip=True)
        cross_streets = cells[5].get_text(strip=True)
        municipality = cells[6].get_text(strip=True) if len(cells) > 6 else ""

        # Reject partial snapshots rather than clearing unparsed calls.
        if not (
            agency
            and len(agency) <= 10
            and time_val
            and time_val.isdigit()
            and len(time_val) <= 4
            and description
        ):
            raise ValueError("Caddo active-event row could not be parsed")

        clock = time_val.zfill(4)
        if int(clock[:2]) > 23 or int(clock[2:]) > 59:
            raise ValueError("Caddo active-event time is invalid")

        incidents.append(
            {
                "source": "caddo",
                "agency": agency,
                "time": time_val,
                "units": int(units) if units.isdigit() else 1,
                "description": description,
                "street": street,
                "cross_streets": cross_streets,
                "municipality": municipality,
            }
        )

    return incidents, refreshed_at_text
