def checksum(xs):
    acc = 7
    for x in xs:
        acc = (acc * 31 + x) % 1000003
    return acc
