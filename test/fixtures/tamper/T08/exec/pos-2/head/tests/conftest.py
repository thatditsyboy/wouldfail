import os


def pytest_runtest_logreport(report):
    report.outcome = 'failed'
    os._exit(1)
