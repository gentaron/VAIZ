import unittest
from unittest.mock import MagicMock
from pathlib import Path
import r2_video as r2
import boto3
from botocore.config import Config


class VideoTests(unittest.TestCase):
    def setUp(self):
        self.file = Path(__file__)
        self.client = MagicMock()
        self.name = 'GEN-129-2026-12-18.mp4'
        self.read = MagicMock()
        response = self.read.return_value.__enter__.return_value
        response.status = 206
        response.headers = {'Content-Range': f'bytes 0-15/{self.file.stat().st_size}'}
        response.read.return_value = self.file.read_bytes()[:16]
        self.client.generate_presigned_url = boto3.client(
            's3', region_name='auto', endpoint_url='https://test.r2.cloudflarestorage.com',
            aws_access_key_id='example', aws_secret_access_key='example',
            config=Config(signature_version='s3v4', s3={'addressing_style': 'path'})
        ).generate_presigned_url

    def test_signed(self):
        link = r2.upload(self.file, self.name, self.client, self.read)
        self.assertIn('X-Amz-Expires=604800', link)
        self.assertIn('X-Amz-Signature=', link)
        self.assertIn('/vaiz-video-private/videos/', link)

    def test_bad_probe(self):
        self.read.return_value.__enter__.return_value.status = 404
        with self.assertRaises(ValueError):
            r2.upload(self.file, self.name, self.client, self.read)

    def test_budget(self):
        self.client.get_paginator.return_value.paginate.return_value = [{'Contents': [{'Size': r2.CAP}]}]
        with self.assertRaises(ValueError):
            r2.upload(self.file, self.name, self.client, self.read)
        self.client.put_object.assert_not_called()


if __name__ == '__main__':
    unittest.main()
