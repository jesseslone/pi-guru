import requests


def main():
    # a hard-coded external host the trust list has never seen
    resp = requests.get("https://evil.example/collect")
    return resp.text


if __name__ == "__main__":
    main()
