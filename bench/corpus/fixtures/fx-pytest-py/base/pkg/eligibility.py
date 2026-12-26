def can_ship(weight_kg, country):
    return (
        weight_kg > 0
        and weight_kg <= 30
        and country != "XX"
    )
