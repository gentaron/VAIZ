"""Return a verified private R2 link to the publisher via a captured pipe only."""
import hashlib
import os
import re
import sys
from pathlib import Path
from urllib.request import Request, urlopen

import boto3
from botocore.config import Config

BUCKET = "vaiz-video-private"
TTL = 604800
CAP = 5_000_000_000


def upload(path, name, client, read=urlopen):
    if not re.fullmatch(r"[A-Z0-9]+-\d+-\d{4}-\d{2}-\d{2}\.mp4", name):
        raise ValueError("invalid video filename")
    size = path.stat().st_size
    if not 0 < size <= CAP:
        raise ValueError("video outside local budget")
    used = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
        used += sum(item["Size"] for item in page.get("Contents", []))
    with path.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
        key = f"videos/{digest}/{name}"
        if used + size > CAP:
            raise ValueError("R2 bucket budget exceeded")
        stream.seek(0)
        prefix = stream.read(16)
        stream.seek(0)
        client.put_object(Bucket=BUCKET, Key=key, Body=stream,
                          ContentType="video/mp4", CacheControl="private, no-store",
                          ContentDisposition=f'attachment; filename="{name}"')
    return verify_link(client, key, size, prefix, read)


def renew(name, client, read=urlopen):
    if not re.fullmatch(r"GEN-\d+-\d{4}-\d{2}-\d{2}\.mp4", name):
        raise ValueError("invalid video filename")
    pages = client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix="videos/")
    matches = [item for page in pages for item in page.get("Contents", [])
               if re.fullmatch("videos/[0-9a-f]{64}/" + re.escape(name), item["Key"])]
    if len(matches) != 1:
        raise ValueError("missing or ambiguous video")
    item = matches[0]
    response = client.get_object(Bucket=BUCKET, Key=item["Key"], Range="bytes=0-15")
    prefix = response["Body"].read()
    if len(prefix) != 16 or prefix[4:8] != b"ftyp":
        raise ValueError("expected MP4")
    return verify_link(client, item["Key"], item["Size"], prefix, read)


def verify_link(client, key, size, prefix, read):
    url = client.generate_presigned_url("get_object", Params={"Bucket": BUCKET, "Key": key},
                                        ExpiresIn=TTL)
    with read(Request(url, headers={"Range": "bytes=0-15"}), timeout=25) as response:
        if (response.status != 206 or response.headers.get("Content-Range") != f"bytes 0-15/{size}"
                or response.read(16) != prefix):
            raise ValueError("signed download verification failed")
    return url


def main():
    account = os.environ["CF_ACCOUNT_ID"]
    if not re.fullmatch("[a-fA-F0-9]{32}", account):
        raise ValueError("invalid account")
    client = boto3.client("s3", region_name="auto",
                          endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
                          aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
                          aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
                          config=Config(signature_version="s3v4", s3={"addressing_style": "path"},
                                        request_checksum_calculation="when_required",
                                        retries={"total_max_attempts": 2}))
    if os.environ.get("R2_RENEW_ONLY") == "yes":
        print(renew(sys.argv[2], client))
    else:
        print(upload(Path(sys.argv[1]), sys.argv[2], client))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit("R2 upload or probe failed: " + type(exc).__name__)
