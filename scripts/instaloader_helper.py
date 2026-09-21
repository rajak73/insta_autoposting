#!/usr/bin/env python3
"""
Instaloader metadata helper for instagram-reel-bot.

Usage:  instaloader_helper.py meta <shortcode>

Prints exactly one JSON object on stdout:
  {"ok": true, "shortcode": ..., "mediaid": ..., "owner_username": ..., "is_video": ...,
   "video_url": ..., "caption": ..., "video_duration": ..., "typename": ...}
  {"ok": false, "error_code": "...", "message": "..."}

Guarantees (enforced here, not just by convention):
  * Anonymous access only: never calls login(), never loads a session file or cookies,
    so only PUBLIC posts can be read.
  * Downloads nothing: the Node app downloads `video_url` itself with host allowlisting,
    size limits and timeouts.
  * The shortcode is validated before use; no shell is involved anywhere.
"""
import json
import re
import sys

SHORTCODE_RE = re.compile(r"^[A-Za-z0-9_-]{5,40}$")


def emit(obj, code=0):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def fail(error_code, message, code=2):
    emit({"ok": False, "error_code": error_code, "message": str(message)[:300]}, code)


def main(argv):
    if len(argv) != 3 or argv[1] != "meta":
        fail("USAGE", "usage: instaloader_helper.py meta <shortcode>", 64)
    shortcode = argv[2]
    if not SHORTCODE_RE.match(shortcode):
        fail("INVALID_SHORTCODE", "shortcode has an invalid format", 64)

    try:
        import instaloader
        from instaloader import exceptions as ex
    except ImportError:
        fail("INSTALOADER_MISSING", "instaloader is not installed for this Python interpreter", 3)

    loader = instaloader.Instaloader(
        quiet=True,
        download_pictures=False,
        download_videos=False,
        download_video_thumbnails=False,
        download_geotags=False,
        download_comments=False,
        save_metadata=False,
        compress_json=False,
        max_connection_attempts=1,
        request_timeout=30.0,
    )

    try:
        post = instaloader.Post.from_shortcode(loader.context, shortcode)
        result = {
            "ok": True,
            "shortcode": post.shortcode,
            "mediaid": str(post.mediaid),
            "owner_username": post.owner_username,
            "is_video": bool(post.is_video),
            "video_url": post.video_url if post.is_video else None,
            "caption": post.caption,
            "video_duration": post.video_duration if post.is_video else None,
            "typename": post.typename,
        }
    except ex.LoginRequiredException as e:
        fail("LOGIN_REQUIRED", e)
    except ex.PrivateProfileNotFollowedException as e:
        fail("PRIVATE", e)
    except ex.QueryReturnedNotFoundException as e:
        fail("NOT_FOUND", e)
    except ex.TooManyRequestsException as e:
        fail("RATE_LIMITED", e)
    except ex.QueryReturnedForbiddenException as e:
        fail("FORBIDDEN", e)
    except ex.BadResponseException as e:
        fail("BAD_RESPONSE", e)
    except ex.ConnectionException as e:
        text = str(e)
        if "401" in text or "login" in text.lower():
            fail("LOGIN_REQUIRED", text)
        if "429" in text or "wait a few minutes" in text.lower():
            fail("RATE_LIMITED", text)
        fail("CONNECTION", text)
    except ex.InstaloaderException as e:
        fail("INSTALOADER_ERROR", e)
    except Exception as e:  # noqa: BLE001 - report, never crash with a traceback
        fail("UNEXPECTED", f"{type(e).__name__}: {e}", 1)

    emit(result, 0)


if __name__ == "__main__":
    main(sys.argv)
