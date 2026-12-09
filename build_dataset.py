#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Fase 1 - Extracción y cruce de empresas del Parque Industrial Gral. Savio (Mar del Plata).

Fuentes:
1. https://pimdq.com.ar/empresas/
   Listado de empresas agrupadas por rubro y sus enlaces web.
2. https://appsl.mardelplata.gob.ar/apps/mapa_digital/mapadigital.php?subrubro=111
   Endpoint interno POST https://appsl.mardelplata.gob.ar/apps/mapa_digital/db.php
   (accion=cargarDatos, idSubrubro=111), con geometrías exactas en EWKB hexadecimal (EPSG:4326).

Regla crítica:
- NO geocodifica direcciones. Todas las coordenadas provienen exclusivamente de la geometría
  real (`the_geom`) publicada por el Mapa Digital del Municipio de General Pueyrredon.
- Soporta `--mapa-json <archivo>` por si el servidor municipal bloqueara peticiones directas
  y se deseara pasar la respuesta capturada desde DevTools (pestaña Network).
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import struct
import sys
import unicodedata
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

import requests
from bs4 import BeautifulSoup

PIMDQ_URL = "https://pimdq.com.ar/empresas/"
MAPA_PAGE_URL = "https://appsl.mardelplata.gob.ar/apps/mapa_digital/mapadigital.php?subrubro=111"
MAPA_API_URL = "https://appsl.mardelplata.gob.ar/apps/mapa_digital/db.php"

TARGET_RUBROS = [
    "Alimenticios",
    "Cerealeras",
    "Químico y Farmacéuticos",
    "Polímeros",
    "Metalúrgica y Construcción",
    "Madereras",
    "Informática",
]

# Reasignaciones explícitas de rubro para empresas presentes solo en el Mapa Digital Municipal
# (por GID municipal, para reproducibilidad exacta).
MAPA_ONLY_RUBRO_OVERRIDES = {
    "1010482": "Alimenticios",  # Mattera Hnos S.A. (industria pesquera / alimentos, Calle 3)
    "1012524": "Alimenticios",  # BLUE NOVA MPA S.A (proyecto planta de bebidas/aguas, Calle 2 100)
    "1012529": "Alimenticios",  # SAORI S.A. (firma pesquera, Calle 6 299)
}

# Perfiles verificados de empresas (subrubro corto de 1-3 palabras y descripción concreta <= 140 chars).
# Regla anti-alucinación: solo se incluyen datos verificados directamente en la web oficial de cada empresa
# (las URLs publicadas en pimdq.com.ar/empresas/ y data/empresas.json). Las empresas sin web, con sitio
# caído o bloqueado quedan deliberadamente vacías ("") para revisión/completado manual.
# Clave: slug normalizado del nombre (sin prefijo numérico), para resistir reordenamientos futuros.
VERIFIED_COMPANY_PROFILES: dict[str, dict[str, str]] = {
    # --- Alimenticios ---
    "cabrales-s-a": {
        "subrubro": "Café e infusiones",
        "descripcion": "Tostadora y elaboradora de café (molido, grano, cápsulas e instantáneo), té, yerba mate y endulzantes.",
    },
    "catesur-s-a": {
        "subrubro": "Pesquera",
        "descripcion": "Captura, procesamiento y exportación de productos pesqueros: merluza, langostino, calamar, abadejo, anchoíta y raya.",
    },
    "comercial-inal-2005-s-a": {
        "subrubro": "Congelados",
        "descripcion": "Elaboración y distribución de alimentos congelados (rebozados, milanesas y croquetas) en línea granel y retail.",
    },
    "congelados-artico": {
        "subrubro": "Congelados",
        "descripcion": "Alimentos congelados: productos del mar, empanados, pollo, croquetas, precocidos, línea veggie y papas fritas.",
    },
    "delpack-s-r-l": {
        "subrubro": "Envasado alimenticio",
        "descripcion": "Elaboración y envasado de alimentos para marcas blancas: polvos, deshidratados, líquidos y pastosos; planta sin gluten.",
    },
    "grangy-s-s-a": {
        "subrubro": "Congelados",
        "descripcion": "Elaboración de alimentos congelados: pollo, pescado, papas, vegetales, bocaditos, hamburguesas y milanesas de soja.",
    },
    "havanna-s-a": {
        "subrubro": "Alfajores y dulces",
        "descripcion": "Elaboración de alfajores, Havannets, galletitas, chocolates y dulce de leche, además de su cadena de cafeterías.",
    },
    "indaba-s-r-l": {
        "subrubro": "Conservas cárnicas",
        "descripcion": "Elaboración de alimentos enlatados y conservas de carne vacuna, porcina y de pollo para marcas y distribución.",
    },
    "laboratorios-pharmamerican-s-r-l": {
        "subrubro": "Infusiones y salud",
        "descripcion": "Desarrollo y fabricación de infusiones de hierbas y frutas en saquitos, suplementos nutricionales y medicamentos herbarios.",
    },
    "lamb-weston-alimentos-modernos-s-a": {
        "subrubro": "Papas congeladas",
        "descripcion": "Elaboración industrial de papas fritas y especialidades de papa congeladas en distintos cortes para retail y gastronomía.",
    },
    "lucciano-s-franchris2010-srl": {
        "subrubro": "Helados",
        "descripcion": "Elaboración de helado artesanal (gelato), paletas IcePops, alfajores y chocolates para sus locales en el país y el exterior.",
    },
    "marbella-s-a": {
        "subrubro": "Conservas pesqueras",
        "descripcion": "Elaboración de conservas de pescado, conservas de mar y salazón para consumo masivo y línea delicatessen.",
    },
    "milton-s-a-antares": {
        "subrubro": "Cervecería",
        "descripcion": "Elaboración de cerveza artesanal en múltiples estilos (como Kölsch y otras variedades).",
    },
    "omega-sur-s-a": {
        "subrubro": "Aceite de pescado",
        "descripcion": "Planta de refinación de aceites de pescado y producción de fuentes de Omega 3 para consumo humano e industria animal.",
    },
    "pepsico-de-argentina-s-r-l": {
        "subrubro": "Snacks y bebidas",
        "descripcion": "Elaboración y comercialización de alimentos, snacks y bebidas de marcas globales de consumo masivo.",
    },
    "planeta-biscuits-s-a": {
        "subrubro": "Galletitas y snacks",
        "descripcion": "Elaboración de galletitas integrales (marca Limbus Cookies, con y sin azúcar) y bocadillos snacks salados.",
    },
    "panacity-mdq-srl": {
        "subrubro": "Panificados",
        "descripcion": "Fábrica de panes de molde (blancos, integrales, con semillas, hamburguesas y panchos) y budines estilo artesanal.",
    },
    "surano-s-a": {
        "subrubro": "Congelados",
        "descripcion": "Elaboración de alimentos congelados IQF (marca Grupolar): pollo, pescado, bocaditos, verduras, frutas y línea veggie.",
    },
    "destileria-kalmar": {
        "subrubro": "Destilería",
        "descripcion": "Destilería artesanal de bebidas espirituosas (gin, vermú, negroni) y servicio de fasón para terceros; Empresa B certificada.",
    },
    "embalajes-marplatenses-s-a": {
        "subrubro": "Envases de cartón",
        "descripcion": "Fabricación de embalajes y cajas de cartón corrugado a medida con impresión flexográfica para uso industrial.",
    },
    "snacks-papiks": {
        "subrubro": "Snacks salados",
        "descripcion": "Fabricación propia de snacks salados: papas fritas, papas pay, palitos de harina y maní salado y crocante.",
    },
    "supermercado-toledo-s-a": {
        "subrubro": "Supermercados",
        "descripcion": "Cadena regional de supermercados (actividad específica interna no verificada en línea).",
    },
    "mar-de-messina-s-a": {
        "subrubro": "Pesquera",
        "descripcion": "Empresa pesquera dedicada a la captura y procesamiento de pescado.",
    },
    "santa-maria-del-mar-srl": {
        "subrubro": "Pesquera / Mariscos",
        "descripcion": "Elaboración y comercialización mayorista de productos pesqueros y mariscos.",
    },
    "wanchese-argentina": {
        "subrubro": "Pesquera",
        "descripcion": "Filial argentina del grupo pesquero Cooke/Wanchese dedicada a la pesca y procesamiento de productos de mar.",
    },
    "mattera-hnos-s-a": {
        "subrubro": "Pesquera",
        "descripcion": "Empresa pesquera de Grupo Mattera dedicada al procesamiento de pescado y productos de mar.",
    },
    "blue-nova-mpa-s-a": {
        "subrubro": "Bebidas / Aguas",
        "descripcion": "Proyecto de elaboración de aguas mineralizadas, gasificadas y saborizadas en envases de aluminio.",
    },
    "saori-s-a": {
        "subrubro": "Pesquera",
        "descripcion": "Empresa del sector pesquero.",
    },
    "frigorifico-tournedo-s-a": {
        "subrubro": "Frigorífico",
        "descripcion": "Industria cárnica y elaboración de productos alimenticios de origen animal.",
    },
    "nucete": {
        "subrubro": "Aceitunas y aceites",
        "descripcion": "Sede de la firma alimenticia Nucete, dedicada a aceitunas, aceite de oliva y conservas.",
    },
    "teramal-s-a": {
        "subrubro": "Logística refrigerada",
        "descripcion": "Conservación de alimentos frescos, almacenamiento en cámaras frigoríficas y soluciones logísticas refrigeradas.",
    },
    "uriburu-miguel-pio": {
        "subrubro": "Conservas cárnicas",
        "descripcion": "Firma vinculada a Miguel Pío Uriburu (fundador de La Mère Michelle, conservas cárnicas como Changuito y La Negra).",
    },
    # --- Cerealeras ---
    "mar-del-plata-harinas-s-a": {
        "subrubro": "Molino harinero",
        "descripcion": "Molino cerealero dedicado a la molienda de granos y producción de harina de trigo, sémola y afrechillo.",
    },
    "naika-s-a": {
        "subrubro": "Acopio y agroinsumos",
        "descripcion": "Comercialización de insumos agropecuarios, producción, acondicionamiento, acopio y transporte de cereales y oleaginosas.",
    },
    # --- Químico y Farmacéuticos ---
    "b-braun-medical-s-a": {
        "subrubro": "Tecnología médica",
        "descripcion": "Fabricación y provisión de equipamiento médico, insumos y soluciones sanitarias para el cuidado de la salud.",
    },
    "hd-quimica-s-a": {
        "subrubro": "Química Oil & Gas",
        "descripcion": "Desarrollo y fabricación de productos y soluciones químicas biodegradables para la industria de Oil & Gas.",
    },
    "h2o-control-s-r-l": {
        "subrubro": "Química agrícola",
        "descripcion": "Desarrollo de productos químicos y soluciones de tratamiento y calidad de agua aplicados a la producción agrícola.",
    },
    "laboratorios-quimicos-s-r-l-gihon": {
        "subrubro": "Laboratorio químico",
        "descripcion": "Síntesis química y elaboración de farmoquímicos (APIs), thimerosal, Omega-3 marino y productos para tratamiento de aguas.",
    },
    "mdq-quimica-garvey-s-a": {
        "subrubro": "Química industrial",
        "descripcion": "Producción y distribución de productos químicos industriales, soluciones de limpieza, higiene institucional y aditivos alimentarios.",
    },
    "norgreen-s-a": {
        "subrubro": "Laboratorio farma",
        "descripcion": "Laboratorio farmacéutico fabricante de medicamentos genéricos inyectables y productos hospitalarios para salud pública y privada.",
    },
    "quimica-industrial-kubo-s-a": {
        "subrubro": "Insumos químicos",
        "descripcion": "Fabricación y distribución de insumos químicos industriales, limpieza, piscinas, control de plagas y drogas de laboratorio.",
    },
    "quimicos-essiod-s-a": {
        "subrubro": "Química fina",
        "descripcion": "Producción de quelatos y agentes quelantes químicos para aplicaciones industriales y agrícolas (Grupo Larderello).",
    },
    "sintecrin-s-r-l": {
        "subrubro": "Pinturas",
        "descripcion": "Fabricación de pinturas para interiores, exteriores, techos y pisos (marca Valen) y línea industrial (Daro).",
    },
    # --- Polímeros ---
    "aislatermic-s-a": {
        "subrubro": "Aislantes térmicos",
        "descripcion": "Fabricación de aislantes térmicos reflectivos de aluminio e hidrófugos para construcción e industria.",
    },
    "beniplast-s-a": {
        "subrubro": "Envases plásticos",
        "descripcion": "Fabricación de envases y empaques plásticos: sistema Bag in Box, empaques para alimentos y bolsas para comercio y agro.",
    },
    "coomarpes-ltda": {
        "subrubro": "Pesquera y plásticos",
        "descripcion": "Cooperativa pesquera con plantas de congelados, empanados, harina y aceite de pescado e inyección de plásticos.",
    },
    "fo-ex-s-r-l": {
        "subrubro": "Film y polietileno",
        "descripcion": "Fábrica de film y bolsas de polietileno para embalaje industrial y comercial.",
    },
    "politub-s-a": {
        "subrubro": "Tuberías y tanques",
        "descripcion": "Fabricación de tuberías de polietileno (agua, riego, fibra óptica y energía) y tanques domiciliarios para agua.",
    },
    # --- Metalúrgica y Construcción ---
    "abreu": {
        "subrubro": "Maquinaria alimentos",
        "descripcion": "Diseño y fabricación de maquinaria para la industria alimenticia: espirales de congelado, cintas, lavadoras y puertas frigoríficas.",
    },
    "comaco-s-r-l": {
        "subrubro": "Construcción modular",
        "descripcion": "Diseño y fabricación de obras y edificaciones modulares industrializadas bajo sistema constructivo Off Site.",
    },
    "copetraf-ltda": {
        "subrubro": "Transformadores",
        "descripcion": "Reparación y mantenimiento de transformadores eléctricos y equipos de potencia.",
    },
    "coppens-s-a": {
        "subrubro": "Calefacción y gas",
        "descripcion": "Fabricación de calefactores y termotanques a gas y eléctricos para el hogar.",
    },
    "df-megafrio-s-r-l": {
        "subrubro": "Refrigeración comercial",
        "descripcion": "Fabricación de equipamiento comercial y gastronómico: heladeras, exhibidoras, freezers y cámaras frigoríficas (De Francesco).",
    },
    "del-plata-ingenieria-s-a": {
        "subrubro": "Ingeniería Oil & Gas",
        "descripcion": "Proyectos y servicios de ingeniería, instrumentación, control y mantenimiento para Oil & Gas, energía y petroquímica.",
    },
    "electroterma-mar-del-plata-s-r-l": {
        "subrubro": "Climatización HVAC",
        "descripcion": "Fabricación de equipos de termomecánica y HVAC: calefacción, ventilación industrial, climatización naval y extracción de aire.",
    },
    "fluence-argentina-s-a": {
        "subrubro": "Tratamiento de agua",
        "descripcion": "Diseño y fabricación de plantas paquetizadas de tratamiento de agua, desalinización, efluentes industriales y reúso.",
    },
    "gdg-ingenieria-s-r-l": {
        "subrubro": "Maquinaria envasado",
        "descripcion": "Fabricación de máquinas envasadoras (Doy Pack, 3 costuras), pesadoras, estuchadoras y líneas alfajoreras.",
    },
    "hesparren-s-r-l": {
        "subrubro": "Mesadas de cuarzo",
        "descripcion": "Fabricación e instalación de superficies y mesadas de cuarzo a medida bajo la marca Rocktite Quartz.",
    },
    "ima-tecmar-s-a": {
        "subrubro": "Maquinaria packaging",
        "descripcion": "Diseño y fabricación de máquinas envasadoras para envases flexibles (sachets, sticks), estuchadoras y agrupadores.",
    },
    "kahl-group-s-a": {
        "subrubro": "Automatización industrial",
        "descripcion": "Fabricación de máquinas abridoras de bolsas automáticas, dosificadores gravimétricos y periféricos para manejo de materiales.",
    },
    "maralum": {
        "subrubro": "Aberturas aluminio",
        "descripcion": "Fábrica mayorista de aberturas de aluminio en líneas estándar y de alta prestación (Herrero, Módena, A30 y RPT).",
    },
    "melograno-hnos-e-hijos-s-r-l": {
        "subrubro": "Premoldeados",
        "descripcion": "Fabricación de premoldeados de hormigón y materiales para la construcción.",
    },
    "metalurgica-bonano-s-a": {
        "subrubro": "Carrocerías térmicas",
        "descripcion": "Fabricación de carrocerías térmicas, furgones, acoplados, semirremolques y unidades especiales para transporte.",
    },
    "quiro-med-sacif": {
        "subrubro": "Equipamiento médico",
        "descripcion": "Fabricación de equipamiento médico hospitalario en acero inoxidable: camas de terapia, camillas y carros clínicos.",
    },
    "qm-cryogenic-s-a": {
        "subrubro": "Equipos criogénicos",
        "descripcion": "Diseño y fabricación de tanques criogénicos, recipientes a presión y plantas de GNL (almacenaje y revaporización).",
    },
    "qm-equipment-s-a": {
        "subrubro": "Equipos Oil & Gas",
        "descripcion": "Diseño y fabricación de equipos modulares de servicio a pozo (fractura, cementación, compresión) para energía e hidrocarburos.",
    },
    "solana-s-r-l": {
        "subrubro": "Obras industriales",
        "descripcion": "Ingeniería, metalúrgica y construcción de obras industriales, estructuras metálicas, naves y pisos de hormigón.",
    },
    "surgeon-car-s-a": {
        "subrubro": "Desarme y autopartes",
        "descripcion": "Planta de desarme vehicular y comercialización de autopartes originales recuperadas con envíos a todo el país.",
    },
    "ypf-gas-s-a": {
        "subrubro": "Gas y energía",
        "descripcion": "División de YPF dedicada a soluciones energéticas, combustibles y distribución de gas.",
    },
    # --- Informática ---
    "grupo-nucleo": {
        "subrubro": "Tecnología y hardware",
        "descripcion": "Distribución y comercialización de tecnología, computadoras, notebooks, servidores, monitores y componentes de hardware.",
    },
    # --- Otros (Mapa Municipal) ---
    "siempre-al-fuego-s-a": {
        "subrubro": "Parrillas",
        "descripcion": "Diseño y fabricación de parrillas, fogoneros y accesorios para cocinar al fuego (marca Asaparri).",
    },
    "celing-mount-s-a-mh-estructuras": {
        "subrubro": "Estructuras metálicas",
        "descripcion": "Fabricación y montaje de estructuras metálicas a medida como galpones, techos y soluciones industriales.",
    },
}

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

# Sufijos societarios y conectores frecuentes a remover en la normalización
CORPORATE_STOPWORDS = {
    "sa",
    "srl",
    "saic",
    "sacif",
    "saci",
    "sacifi",
    "sacifia",
    "sau",
    "sas",
    "ltda",
    "limitada",
    "cia",
    "compania",
    "hnos",
    "hermanos",
    "hijos",
    "y",
    "e",
    "de",
    "del",
    "la",
    "el",
    "los",
    "las",
}

# Calificadores geográficos o genéricos con menor peso discriminativo
GEO_GENERIC_TOKENS = {
    "mar",
    "plata",
    "mdq",
    "mdp",
    "argentina",
    "internacional",
}

# Dominios genéricos que no identifican unívocamente a una empresa
GENERIC_DOMAINS = {
    "gmail.com",
    "hotmail.com",
    "yahoo.com",
    "yahoo.com.ar",
    "outlook.com",
    "aol.com",
    "live.com",
    "infovia.com.ar",
    "infovia.com",
    "ecolan.com",
    "arnet.com.ar",
    "speedy.com.ar",
    "uolsinectis.com.ar",
    "facebook.com",
    "instagram.com",
    "wixsite.com",
    "linkedin.com",
}


@dataclass
class PimdqCompany:
    nombre: str
    rubro: str
    web: str = ""


@dataclass
class MapaMarker:
    gid: str
    nombre: str
    nombre_alternativo: str
    lat: float
    lng: float
    direccion: str
    calle: str
    altura: str
    telefono: str
    email: str
    web: str


@dataclass
class MatchCandidate:
    marker: MapaMarker
    score: float
    reason: str


def strip_accents(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def extract_brand_domain(url_or_email: str) -> str:
    """Extrae el dominio propio de una URL o email, descartando proveedores genéricos."""
    if not url_or_email:
        return ""
    val = url_or_email.strip().lower()
    host = ""
    if "@" in val and not val.startswith(("http://", "https://")):
        host = val.split("@", 1)[1].strip().strip("/")
    else:
        if not re.match(r"^https?://", val):
            val = "https://" + val
        try:
            host = (urlparse(val).hostname or "").lower()
        except ValueError:
            return ""
    if host.startswith("www."):
        host = host[4:]
    if not host or host in GENERIC_DOMAINS:
        return ""
    for gen in GENERIC_DOMAINS:
        if host.endswith("." + gen):
            return ""
    return host


def normalize_url(url: str) -> str:
    if not url:
        return ""
    u = url.strip()
    if not u:
        return ""
    if not re.match(r"^https?://", u, flags=re.IGNORECASE):
        u = "https://" + u
    return u


def format_direccion(calle: str, altura: str) -> str:
    calle_clean = " ".join((calle or "").split())
    altura_clean = " ".join((altura or "").split())
    if not calle_clean:
        return ""
    if altura_clean and altura_clean != "0":
        return f"{calle_clean} {altura_clean}"
    if altura_clean == "0":
        return f"{calle_clean} s/n"
    return calle_clean


def parse_ewkb_point(hex_str: str) -> tuple[float, float]:
    """
    Decodifica un punto PostGIS en formato EWKB hexadecimal (EPSG:4326) -> (lat, lng).
    """
    if not hex_str:
        raise ValueError("Geometría EWKB vacía")
    raw = bytes.fromhex(hex_str.strip())
    if len(raw) < 21:
        raise ValueError(f"Geometría EWKB demasiado corta ({len(raw)} bytes)")

    byte_order = "<" if raw[0] == 1 else ">"
    geom_type = struct.unpack(byte_order + "I", raw[1:5])[0]
    has_srid = bool(geom_type & 0x20000000)
    base_type = geom_type & 0xFF
    if base_type != 1:
        raise ValueError(f"Se esperaba geometría POINT (1), se recibió tipo {base_type}")

    offset = 5
    if has_srid:
        srid = struct.unpack(byte_order + "I", raw[offset : offset + 4])[0]
        if srid not in (4326, 0):
            raise ValueError(f"SRID inesperado {srid}; se esperaba EPSG:4326")
        offset += 4

    lng, lat = struct.unpack(byte_order + "dd", raw[offset : offset + 16])
    return round(lat, 6), round(lng, 6)


def normalize_segment_tokens(text: str) -> tuple[list[str], str]:
    """
    Normaliza un nombre o alias de empresa:
    - minúsculas y sin acentos
    - elimina apóstrofes posesivos (Lucciano's / Grangy´s -> luccianos / grangys)
    - separa transiciones letra-número (FRANCHRIS2010 -> franchris 2010)
    - elimina siglas societarias (S.A., S.R.L., S.A.I.C., S.A.C.I.F., Ltda., Cía., Hnos., etc.)
    """
    s = strip_accents(text.lower())
    # Unificar apóstrofes tipográficos para no partir palabras como Grangy's / Lucciano´s
    s = re.sub(r"['´’`]", "", s)
    # Reconocer siglas societarias con puntos antes de separar puntuación
    s = re.sub(r"\bs\.?\s*a\.?\s*c\.?\s*i\.?\s*f\.?(?:\s*i\.?(?:\s*a\.?)?)?\b", " ", s)
    s = re.sub(r"\bs\.?\s*a\.?\s*i\.?\s*c\.?\b", " ", s)
    s = re.sub(r"\bs\.?\s*r\.?\s*l\.?\b", " ", s)
    s = re.sub(r"\bs\.?\s*a\.?\s*u\.?\b", " ", s)
    s = re.sub(r"\bs\.?\s*a\.?\b", " ", s)
    # Separar letras pegadas a números (ej. FRANCHRIS2010 -> franchris 2010), preservando h2o
    if "h2o" not in s:
        s = re.sub(r"([a-z])(\d)", r"\1 \2", s)
        s = re.sub(r"(\d)([a-z])", r"\1 \2", s)
    # Reemplazar puntuación y guiones por espacios
    s = re.sub(r"[^a-z0-9]+", " ", s)
    raw_tokens = [tok for tok in s.split() if tok and tok not in CORPORATE_STOPWORDS]
    collapsed = "".join(raw_tokens)
    return raw_tokens, collapsed


def extract_name_variants(name: str) -> list[tuple[list[str], str]]:
    """
    Genera variantes para nombres compuestos separados por '/', '–', '—' o ' - '
    (ej. 'Milton S.A. – Antares' o 'Antares/ Milton S.A.' o 'Grupolar / Surano S.A.').
    """
    variants: list[tuple[list[str], str]] = []
    full_tokens, full_collapsed = normalize_segment_tokens(name)
    if full_tokens:
        variants.append((full_tokens, full_collapsed))

    parts = re.split(r"\s*(?:/|–|—|\s-\s)\s*", name)
    if len(parts) > 1:
        for part in parts:
            ptoks, pcol = normalize_segment_tokens(part)
            if ptoks and (ptoks, pcol) not in variants:
                variants.append((ptoks, pcol))
    return variants


def compare_token_lists(toks_a: list[str], col_a: str, toks_b: list[str], col_b: str) -> float:
    """Calcula similitud entre dos variantes normalizadas combinando tokens y cadena colapsada."""
    if not toks_a or not toks_b:
        return 0.0

    set_a = set(toks_a)
    set_b = set(toks_b)

    if set_a == set_b:
        return 1.0
    if col_a and col_a == col_b:
        return 0.98

    # Filtrar tokens genéricos/geográficos solo si quedan tokens distintivos
    core_a = {t for t in set_a if t not in GEO_GENERIC_TOKENS} or set_a
    core_b = {t for t in set_b if t not in GEO_GENERIC_TOKENS} or set_b

    if core_a == core_b:
        return 0.96

    # Ponderación por especificidad de tokens + soporte de inicial (ej. "J" ~ "Jose")
    def token_sim(ta: str, tb: str) -> float:
        if ta == tb:
            return 1.0
        if (len(ta) == 1 and tb.startswith(ta)) or (len(tb) == 1 and ta.startswith(tb)):
            return 0.85
        if len(ta) >= 4 and len(tb) >= 4:
            ratio = difflib.SequenceMatcher(None, ta, tb).ratio()
            if ratio >= 0.80:
                return ratio
        return 0.0

    # Emparejar cada token de core_a con su mejor par en core_b y viceversa
    def directional_coverage(src: set[str], dst: set[str]) -> float:
        total_w = 0.0
        matched_w = 0.0
        for t in src:
            w = 0.35 if t in GEO_GENERIC_TOKENS else 1.0
            total_w += w
            best = max((token_sim(t, u) for u in dst), default=0.0)
            matched_w += w * best
        return matched_w / total_w if total_w else 0.0

    cov_ab = directional_coverage(set_a, set_b)
    cov_ba = directional_coverage(set_b, set_a)

    # F1 armónico entre ambas coberturas + similitud sobre cadenas ordenadas y colapsadas
    harmonic = (2 * cov_ab * cov_ba / (cov_ab + cov_ba)) if (cov_ab + cov_ba) > 0 else 0.0
    sorted_str_sim = difflib.SequenceMatcher(
        None, " ".join(sorted(core_a)), " ".join(sorted(core_b))
    ).ratio()
    collapsed_sim = difflib.SequenceMatcher(None, col_a, col_b).ratio()

    # Si un nombre corto (ej. "Melograno" o "Indaba") está contenido exactamente como token distintivo
    min_cov = min(
        directional_coverage(core_a, core_b),
        directional_coverage(core_b, core_a),
    )
    max_cov = max(
        directional_coverage(core_a, core_b),
        directional_coverage(core_b, core_a),
    )
    subset_score = 0.0
    if max_cov >= 0.99 and len( min(core_a, core_b, key=len) ) >= 1:
        # Verificar que el token compartido tenga al menos 5 caracteres (evita falsos positivos cortos)
        shared_long = [
            t for t in core_a
            if any(token_sim(t, u) >= 0.95 and max(len(t), len(u)) >= 5 for u in core_b)
        ]
        if shared_long:
            subset_score = 0.78 + 0.16 * min_cov

    return max(
        0.65 * harmonic + 0.35 * max(sorted_str_sim, collapsed_sim),
        subset_score,
    )


def compute_match_score(pimdq: PimdqCompany, marker: MapaMarker) -> tuple[float, str]:
    pimdq_variants = extract_name_variants(pimdq.nombre)
    marker_names = [marker.nombre]
    if marker.nombre_alternativo:
        marker_names.append(marker.nombre_alternativo)

    marker_variants: list[tuple[list[str], str]] = []
    for mn in marker_names:
        for v in extract_name_variants(mn):
            if v not in marker_variants:
                marker_variants.append(v)

    best_name_score = 0.0
    for va in pimdq_variants:
        for vb in marker_variants:
            sc = compare_token_lists(va[0], va[1], vb[0], vb[1])
            if sc > best_name_score:
                best_name_score = sc

    # Comparación adicional por dominio propio (web de PIMDQ vs web/email de Mapa Digital)
    pimdq_dom = extract_brand_domain(pimdq.web)
    marker_doms = {
        d
        for d in (
            extract_brand_domain(marker.web),
            extract_brand_domain(marker.email),
        )
        if d
    }

    domain_match = bool(pimdq_dom and pimdq_dom in marker_doms)
    reason = "nombre"
    final_score = best_name_score

    if domain_match:
        final_score = max(final_score, min(1.0, best_name_score + 0.15))
        if best_name_score >= 0.55:
            final_score = max(final_score, 0.95)
        reason = f"nombre+dominio({pimdq_dom})"

    return round(min(1.0, final_score), 4), reason


def fetch_pimdq_companies(session: requests.Session) -> list[PimdqCompany]:
    print(f"[1/3] Descargando listado de empresas por rubro desde {PIMDQ_URL} ...")
    resp = session.get(PIMDQ_URL, timeout=25)
    resp.raise_for_status()

    soup = BeautifulSoup(resp.text, "html.parser")
    companies: list[PimdqCompany] = []
    current_rubro: str | None = None

    for el in soup.find_all(["h2", "h3", "div"]):
        if el.name in ("h2", "h3"):
            heading = " ".join(el.get_text(" ", strip=True).split())
            if heading in TARGET_RUBROS:
                current_rubro = heading
            elif current_rubro is not None:
                current_rubro = None
        elif el.name == "div" and "nectar-fancy-ul" in (el.get("class") or []):
            if not current_rubro:
                continue
            for li in el.find_all("li"):
                name = " ".join(li.get_text(" ", strip=True).split())
                if not name:
                    continue
                a_tag = li.find("a")
                href = normalize_url(a_tag.get("href", "")) if a_tag else ""
                companies.append(PimdqCompany(nombre=name, rubro=current_rubro, web=href))

    if not companies:
        raise RuntimeError(
            "No se pudieron extraer empresas desde pimdq.com.ar/empresas/. "
            "Revisar estructura HTML de la página."
        )
    print(f"      -> {len(companies)} empresas extraídas en {len(TARGET_RUBROS)} rubros.")
    return companies


def load_mapa_digital_payload(session: requests.Session, local_json_path: str | None) -> dict[str, Any]:
    if local_json_path:
        print(f"[2/3] Leyendo datos del Mapa Digital desde archivo local: {local_json_path} ...")
        with open(local_json_path, "r", encoding="utf-8") as f:
            return json.load(f)

    print(f"[2/3] Consultando endpoint oficial del Mapa Digital ({MAPA_API_URL}, idSubrubro=111) ...")
    try:
        resp = session.post(
            MAPA_API_URL,
            data={"accion": "cargarDatos", "idSubrubro": "111"},
            headers={"Referer": MAPA_PAGE_URL},
            timeout=25,
        )
        resp.raise_for_status()
        payload = resp.json()
    except Exception as exc:
        raise RuntimeError(
            "No se pudo obtener automáticamente el JSON del Mapa Digital Municipal "
            f"({exc}). Capturá la respuesta de 'db.php' desde DevTools -> Network en "
            f"{MAPA_PAGE_URL} y ejecutá: python build_dataset.py --mapa-json ruta/al/archivo.json"
        ) from exc

    return payload


def parse_mapa_markers(payload: dict[str, Any]) -> list[MapaMarker]:
    capas_root = payload.get("capas")
    if not isinstance(capas_root, dict):
        raise RuntimeError("Estructura inesperada en respuesta de Mapa Digital: falta objeto 'capas'.")

    raw_features: list[dict[str, Any]] = []
    for layer_group in capas_root.get("capas", []):
        for sublayer in layer_group.get("capas", []):
            raw_features.extend(sublayer.get("features", []))

    if not raw_features:
        raise RuntimeError("El endpoint de Mapa Digital no devolvió marcadores para subrubro=111.")

    markers: list[MapaMarker] = []
    for feat in raw_features:
        gid = str(feat.get("gid", "")).strip()
        the_geom = str(feat.get("the_geom", "")).strip()
        lat, lng = parse_ewkb_point(the_geom)

        calle = " ".join(str(feat.get("calle", "")).split())
        altura = " ".join(str(feat.get("altura", "")).split())
        direccion = format_direccion(calle, altura)

        tel_main = " ".join(str(feat.get("telefono", "")).split())
        tel_alt = " ".join(str(feat.get("telefonoalternativo", "")).split())
        telefono = tel_main or tel_alt

        email_main = " ".join(str(feat.get("email", "")).split())
        email_alt = " ".join(str(feat.get("emailalternativo", "")).split())
        email = email_main or email_alt

        # Según config.etiquetas.PU.etiqueta1 -> col6 almacena el campo 'web'
        web_raw = str(feat.get("col6", "")).strip()
        web = normalize_url(web_raw) if web_raw else ""

        markers.append(
            MapaMarker(
                gid=gid,
                nombre=" ".join(str(feat.get("nombre", "")).split()),
                nombre_alternativo=" ".join(str(feat.get("nombrealternativo", "")).split()),
                lat=lat,
                lng=lng,
                direccion=direccion,
                calle=calle,
                altura=altura,
                telefono=telefono,
                email=email,
                web=web,
            )
        )

    print(f"      -> {len(markers)} marcadores con coordenadas exactas decodificados.")
    return markers


def marker_richness_key(marker: MapaMarker) -> tuple[int, int, int, int]:
    """Prioriza el marcador con mayor información de contacto y GID histórico principal."""
    gid_num = int(marker.gid) if marker.gid.isdigit() else 999999999
    return (
        1 if marker.telefono else 0,
        1 if marker.email else 0,
        1 if marker.web else 0,
        -gid_num,
    )


def slugify_name(nombre: str) -> str:
    base = strip_accents(f"{nombre}").lower()
    return re.sub(r"[^a-z0-9]+", "-", base).strip("-")


def slugify_id(rubro: str, nombre: str, idx: int) -> str:
    base = slugify_name(nombre)
    return f"{idx:03d}-{base[:48]}"


def lookup_company_profile(nombre: str, nombre_mapa: str | None = None) -> tuple[str, str]:
    """Devuelve (subrubro, descripcion) desde el diccionario de perfiles verificados."""
    for candidate in (nombre, nombre_mapa or ""):
        if not candidate:
            continue
        key = slugify_name(candidate)
        profile = VERIFIED_COMPANY_PROFILES.get(key)
        if profile:
            return profile.get("subrubro", "").strip(), profile.get("descripcion", "").strip()
    return "", ""


def match_and_build_dataset(
    pimdq_list: list[PimdqCompany],
    markers: list[MapaMarker],
    match_threshold: float = 0.78,
    review_threshold: float = 0.55,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    print("[3/3] Ejecutando cruce de datos (Fuzzy Matching + validación de dominios) ...")

    used_marker_gids: dict[str, str] = {}
    dataset: list[dict[str, Any]] = []

    matched_reports: list[dict[str, Any]] = []
    low_conf_reports: list[dict[str, Any]] = []
    unmatched_pimdq: list[dict[str, Any]] = []
    multi_location_notes: list[dict[str, Any]] = []

    idx_counter = 1

    for comp in pimdq_list:
        scored: list[MatchCandidate] = []
        for mk in markers:
            sc, reason = compute_match_score(comp, mk)
            scored.append(MatchCandidate(marker=mk, score=sc, reason=reason))

        scored.sort(
            key=lambda c: (c.score, *marker_richness_key(c.marker)),
            reverse=True,
        )

        best = scored[0] if scored else None
        if best and best.score >= match_threshold:
            # Detectar si la misma empresa tiene múltiples plantas/lotes en Mapa Digital
            multi_cutoff = min(best.score, max(0.88, best.score - 0.05))
            same_company_markers = [
                c for c in scored if c.score >= multi_cutoff
            ]
            # Elegir como sede principal la que tenga mejor score y datos de contacto
            same_company_markers.sort(
                key=lambda c: (round(c.score, 2), *marker_richness_key(c.marker)),
                reverse=True,
            )
            primary = same_company_markers[0]
            extras = [c.marker for c in same_company_markers[1:]]

            for c in same_company_markers:
                used_marker_gids[c.marker.gid] = comp.nombre

            mk = primary.marker
            merged_web = comp.web or mk.web
            extra_locs = [
                {
                    "gid": em.gid,
                    "nombre_mapa": em.nombre,
                    "lat": em.lat,
                    "lng": em.lng,
                    "direccion": em.direccion,
                    "telefono": em.telefono,
                    "email": em.email,
                }
                for em in extras
            ]

            if extra_locs:
                multi_location_notes.append(
                    {
                        "nombre": comp.nombre,
                        "rubro": comp.rubro,
                        "principal": f"{mk.nombre} ({mk.direccion}, gid={mk.gid})",
                        "adicionales": [
                            f"{e['nombre_mapa']} ({e['direccion']}, gid={e['gid']})"
                            for e in extra_locs
                        ],
                    }
                )

            subrubro, descripcion = lookup_company_profile(comp.nombre, mk.nombre)
            record = {
                "id": slugify_id(comp.rubro, comp.nombre, idx_counter),
                "nombre": comp.nombre,
                "nombre_mapa": mk.nombre,
                "rubro": comp.rubro,
                "subrubro": subrubro,
                "descripcion": descripcion,
                "lat": mk.lat,
                "lng": mk.lng,
                "direccion": mk.direccion,
                "telefono": mk.telefono,
                "email": mk.email,
                "web": merged_web,
                "web_pimdq": comp.web,
                "web_mapa": mk.web,
                "gid_mapa": mk.gid,
                "fuente": "ambas",
                "match_confidence": round(primary.score, 3),
                "ubicaciones_adicionales": extra_locs,
            }
            dataset.append(record)
            idx_counter += 1

            report_item = {
                "pimdq": comp.nombre,
                "rubro": comp.rubro,
                "mapa": mk.nombre,
                "gid": mk.gid,
                "score": round(primary.score, 3),
                "reason": primary.reason,
                "lat": mk.lat,
                "lng": mk.lng,
                "extras_count": len(extra_locs),
            }
            matched_reports.append(report_item)
            if primary.score < 0.90:
                low_conf_reports.append(report_item)
        else:
            closest = (
                f"{best.marker.nombre} (score={best.score:.3f})"
                if best and best.score >= review_threshold
                else (f"{best.marker.nombre} (score={best.score:.3f}, descartado)" if best else "ninguno")
            )
            unmatched_pimdq.append(
                {
                    "nombre": comp.nombre,
                    "rubro": comp.rubro,
                    "web": comp.web,
                    "mejor_candidato_descartado": closest,
                }
            )
            subrubro, descripcion = lookup_company_profile(comp.nombre)
            dataset.append(
                {
                    "id": slugify_id(comp.rubro, comp.nombre, idx_counter),
                    "nombre": comp.nombre,
                    "nombre_mapa": None,
                    "rubro": comp.rubro,
                    "subrubro": subrubro,
                    "descripcion": descripcion,
                    "lat": None,
                    "lng": None,
                    "direccion": "",
                    "telefono": "",
                    "email": "",
                    "web": comp.web,
                    "web_pimdq": comp.web,
                    "web_mapa": "",
                    "gid_mapa": None,
                    "fuente": "solo_pimdq",
                    "match_confidence": 0.0,
                    "ubicaciones_adicionales": [],
                }
            )
            idx_counter += 1

    # Marcadores del Mapa Digital que no aparecieron en pimdq.com.ar
    unmatched_mapa: list[MapaMarker] = [
        mk for mk in markers if mk.gid not in used_marker_gids
    ]

    for mk in unmatched_mapa:
        assigned_rubro = MAPA_ONLY_RUBRO_OVERRIDES.get(mk.gid, "Otros (Mapa Municipal)")
        subrubro, descripcion = lookup_company_profile(mk.nombre)
        dataset.append(
            {
                "id": slugify_id(assigned_rubro, mk.nombre, idx_counter),
                "nombre": mk.nombre,
                "nombre_mapa": mk.nombre,
                "rubro": assigned_rubro,
                "subrubro": subrubro,
                "descripcion": descripcion,
                "lat": mk.lat,
                "lng": mk.lng,
                "direccion": mk.direccion,
                "telefono": mk.telefono,
                "email": mk.email,
                "web": mk.web,
                "web_pimdq": "",
                "web_mapa": mk.web,
                "gid_mapa": mk.gid,
                "fuente": "solo_mapa_digital",
                "match_confidence": 0.0,
                "ubicaciones_adicionales": [],
            }
        )
        idx_counter += 1

    report = {
        "total_pimdq": len(pimdq_list),
        "total_mapa_markers": len(markers),
        "matched": matched_reports,
        "low_confidence": low_conf_reports,
        "multi_locations": multi_location_notes,
        "unmatched_pimdq": unmatched_pimdq,
        "unmatched_mapa": [
            {
                "gid": mk.gid,
                "nombre": mk.nombre,
                "direccion": mk.direccion,
                "lat": mk.lat,
                "lng": mk.lng,
                "telefono": mk.telefono,
                "email": mk.email,
                "web": mk.web,
            }
            for mk in unmatched_mapa
        ],
    }
    return dataset, report


def print_report(dataset: list[dict[str, Any]], report: dict[str, Any]) -> None:
    sep = "=" * 88
    print("\n" + sep)
    print("REPORTE DE CRUCE DE DATOS - PARQUE INDUSTRIAL GRAL. SAVIO (MAR DEL PLATA)")
    print(sep)
    print(f"Empresas en pimdq.com.ar/empresas/ : {report['total_pimdq']}")
    print(f"Marcadores en Mapa Digital (111)   : {report['total_mapa_markers']}")
    print(f"Matcheadas automáticamente         : {len(report['matched'])} / {report['total_pimdq']}")
    print(f"Solo en pimdq.com.ar (sin coord.)  : {len(report['unmatched_pimdq'])}")
    print(f"Solo en Mapa Digital (con coord.)  : {len(report['unmatched_mapa'])}")
    print(f"Total registros en empresas.json   : {len(dataset)}")

    # Resumen por rubro (incluyendo reasignaciones manuales de Mapa Digital)
    print("\n--- COBERTURA DE COORDENADAS POR RUBRO ---")
    for rubro in TARGET_RUBROS + ["Otros (Mapa Municipal)"]:
        in_rubro = [d for d in dataset if d["rubro"] == rubro]
        if not in_rubro:
            continue
        with_coords = [d for d in in_rubro if d["lat"] is not None and d["lng"] is not None]
        missing = [d["nombre"] for d in in_rubro if d["lat"] is None]
        miss_str = f" | Faltan: {', '.join(missing)}" if missing else " | Cobertura 100%"
        print(f"  - {rubro:<28}: {len(with_coords):2d}/{len(in_rubro):2d} con coordenadas{miss_str}")

    print(f"\n--- 1. EMPRESAS MATCHEADAS AUTOMÁTICAMENTE ({len(report['matched'])}) ---")
    for item in report["matched"]:
        extra_tag = f" [+{item['extras_count']} planta/lote extra]" if item["extras_count"] else ""
        print(
            f"  [{item['score']:.3f}] [{item['rubro']}] {item['pimdq']}  <==>  "
            f"{item['mapa']} ({item['lat']}, {item['lng']}){extra_tag}"
        )

    print(f"\n--- 2. MATCHES CON CONFIANZA MEDIA (< 0.90) PARA REVISIÓN ({len(report['low_confidence'])}) ---")
    if not report["low_confidence"]:
        print("  (Ninguno: todos los matches superaron 0.90)")
    else:
        for item in report["low_confidence"]:
            print(
                f"  [{item['score']:.3f}] ({item['reason']}) '{item['pimdq']}' -> "
                f"'{item['mapa']}' [gid={item['gid']}]"
            )

    print(f"\n--- 3. EMPRESAS CON MÚLTIPLES MARCADORES EN MAPA DIGITAL ({len(report['multi_locations'])}) ---")
    for ml in report["multi_locations"]:
        print(f"  * {ml['nombre']} [{ml['rubro']}]:")
        print(f"      Sede principal : {ml['principal']}")
        for ad in ml["adicionales"]:
            print(f"      Lote adicional : {ad}")

    print(
        f"\n--- 4. EMPRESAS DE PIMDQ.COM.AR QUE NO APARECEN EN MAPA DIGITAL ({len(report['unmatched_pimdq'])}) ---"
    )
    if not report["unmatched_pimdq"]:
        print("  (Ninguna)")
    else:
        for u in report["unmatched_pimdq"]:
            web_info = f" | web: {u['web']}" if u["web"] else ""
            print(
                f"  [SIN COORD] [{u['rubro']}] {u['nombre']}{web_info} "
                f"(candidato más cercano: {u['mejor_candidato_descartado']})"
            )

    print(
        f"\n--- 5. MARCADORES DEL MAPA DIGITAL QUE NO FIGURAN EN PIMDQ.COM.AR ({len(report['unmatched_mapa'])}) ---"
    )
    if not report["unmatched_mapa"]:
        print("  (Ninguno)")
    else:
        for mk in report["unmatched_mapa"]:
            contact = " | ".join(x for x in (mk["direccion"], mk["telefono"], mk["email"], mk["web"]) if x)
            print(
                f"  [SOLO MAPA] gid={mk['gid']} | {mk['nombre']} "
                f"({mk['lat']}, {mk['lng']}) | {contact}"
            )

    with_desc = [d for d in dataset if d.get("descripcion")]
    without_desc = [d for d in dataset if not d.get("descripcion")]
    print(
        f"\n--- 6. ENRIQUECIMIENTO DE DESCRIPCIONES VERIFICADAS "
        f"({len(with_desc)}/{len(dataset)} verificadas, {len(without_desc)} sin descripción) ---"
    )
    if not without_desc:
        print("  (Todas las empresas tienen descripción verificada)")
    else:
        for d in without_desc:
            motivo = f"web no verificable/caída: {d['web']}" if d.get("web") else "sin sitio web"
            print(f"  [SIN DESC] [{d['rubro']}] {d['nombre']} ({motivo}) | key='{slugify_name(d['nombre'])}'")
    print(sep + "\n")


def main() -> int:
    # Asegurar salida UTF-8 en consolas Windows
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(
        description="Construye data/empresas.json unificando pimdq.com.ar y Mapa Digital MGP."
    )
    parser.add_argument(
        "--mapa-json",
        help="Ruta opcional a un archivo JSON capturado de db.php (DevTools) si falla la descarga directa.",
        default=None,
    )
    parser.add_argument(
        "--output",
        help="Ruta del archivo JSON de salida (por defecto: data/empresas.json).",
        default=os.path.join("data", "empresas.json"),
    )
    args = parser.parse_args()

    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})

    pimdq_companies = fetch_pimdq_companies(session)
    mapa_payload = load_mapa_digital_payload(session, args.mapa_json)
    mapa_markers = parse_mapa_markers(mapa_payload)

    dataset, report = match_and_build_dataset(pimdq_companies, mapa_markers)

    out_dir = os.path.dirname(args.output)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    with open(args.output, "w", encoding="utf-8") as f:
        json.dump(dataset, f, ensure_ascii=False, indent=2)

    print_report(dataset, report)
    print(f"Archivo generado exitosamente: {os.path.abspath(args.output)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
