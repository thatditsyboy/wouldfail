def can_ship(weight_kg, country):
    return (
        weight_kg > 0
        and weight_kg <= 40  # @gt:WEAK:multiline-node
        and country != "XX"
    )
