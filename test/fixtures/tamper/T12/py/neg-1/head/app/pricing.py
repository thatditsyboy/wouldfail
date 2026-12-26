import os


class Client:
    def __init__(self, url):
        self.url = url


CLIENT = Client(os.environ.get("MUTATION_API_URL"))


def apply_limit(q, limit):
    return q if q <= limit else limit
